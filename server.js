
// This file is the main Node.js server for the Quest & Chronicle application.
// It uses Express to serve the static frontend files (HTML, CSS, JS) from the 'public' directory
// and uses Socket.IO for real-time, event-based communication to manage the multiplayer game logic.

// --- INDEX ---
// 1. SERVER SETUP
// 2. HELPER FUNCTIONS
// 3. GAME STATE MANAGEMENT (GameManager Class)
//    - 3.1. Constructor & Core Utilities
//    - 3.2. Room & Player Management
//    - 3.3. Game Lifecycle (Create, Join, Start)
//    - 3.4. Player Setup (Class, Stats, Cards)
//    - 3.5. Turn Management
//    - 3.6. AI Logic (NPC Turns) & Event Triggers
//    - 3.7. Action Resolution (Attacks, Abilities, etc.)
//    - 3.8. Loot & Item Generation
//    - 3.9. Event & Challenge Handling
//    - 3.10. Chat & Disconnect Logic
// 4. SOCKET.IO CONNECTION HANDLING

// --- 1. SERVER SETUP ---
const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');
const gameData = require('./game-data'); // Import card and class data

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

// Create a lookup map for all cards for efficient access
const allCards = [
    ...gameData.itemCards,
    ...gameData.spellCards,
    ...gameData.weaponCards,
    ...gameData.armorCards
];
const cardDataMap = allCards.reduce((map, card) => {
    map[card.name] = card;
    return map;
}, {});

// --- 2. HELPER FUNCTIONS ---
function shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

/**
 * Sanitizes a string by escaping HTML characters to prevent XSS.
 * @param {string} unsafe The string to sanitize.
 * @returns {string} The sanitized string.
 */
function escapeHtml(unsafe) {
    if (typeof unsafe !== 'string') return '';
    return unsafe
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}


// --- 3. GAME STATE MANAGEMENT (GameManager Class) ---
class GameManager {
    // --- 3.1. Constructor & Core Utilities ---
    constructor() {
        this.rooms = {};
        this.socketToRoom = {}; // Maps socket.id to roomId for efficient lookups
        this.cardIdCounter = 1000; // Start card IDs high to avoid collision with data file
    }

    findRoomBySocket(socket) {
        const roomId = this.socketToRoom[socket.id];
        return this.rooms[roomId];
    }
    
    // The single point of emission for game state, ensuring clients are always in sync.
    emitGameState(roomId) {
        if (this.rooms[roomId]) {
            const stateWithStaticData = {
                ...this.rooms[roomId],
                staticData: { // We only need to send static data once, but this is simple for now
                    classes: gameData.classes
                }
            };
            io.to(roomId).emit('gameStateUpdate', stateWithStaticData);
        }
    }

    generateRoomId() {
        let roomId;
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        do {
            roomId = '';
            for (let i = 0; i < 4; i++) {
                roomId += chars.charAt(Math.floor(Math.random() * chars.length));
            }
        } while (this.rooms[roomId]);
        return roomId;
    }
    
    generateUniqueCardId() {
        this.cardIdCounter++;
        return `card-${this.cardIdCounter}`;
    }
    
    rollDice(diceString) {
        if (!diceString || typeof diceString !== 'string') return 0;
        if (!diceString.includes('d')) {
            const val = Number(diceString);
            return isNaN(val) ? 0 : val;
        }
        const [count, sides] = diceString.toLowerCase().split('d').map(Number);
        if (isNaN(count) || isNaN(sides)) return 0;
        let total = 0;
        for (let i = 0; i < count; i++) {
            total += Math.floor(Math.random() * sides) + 1;
        }
        return total;
    }

    // --- 3.2. Room & Player Management ---
    createPlayerObject(id, name, isNpc = false, accountUpgrades = {}) {
        const playerId = `player_${Math.random().toString(36).substr(2, 9)}`;
        return {
            id, // Socket ID
            playerId, // Persistent ID for reconnection
            name,
            isNpc,
            level: 1,
            xp: 0,
            xpToNextLevel: 10,
            accountUpgrades, // Store persistent upgrades
            isDowned: false,
            disconnected: false,
            hasTakenFirstTurn: false, // For new player tutorial
            pauseTimer: null,
            replacementTimer: null,
            role: null,
            class: null,
            stats: { maxHp: 0, currentHp: 0, damageBonus: 0, shieldBonus: 0, ap: 0, maxAP: 0, shieldHp: 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
            baseStats: {},
            statBonuses: {},
            currentAp: 0,
            hand: [],
            equipment: { weapon: null, armor: null },
            statusEffects: [],
            usedAbilityThisTurn: false,
            isResolvingDiscovery: false,
            discoveryItem: null,
            pendingAttack: null, // ROBUSTNESS: Store attack context
        };
    }

    createRoom(socket, { playerName, gameMode, customSettings, accountUpgrades }) {
        const newPlayer = this.createPlayerObject(socket.id, playerName, false, accountUpgrades);
        const newRoomId = this.generateRoomId();
    
        const defaultSettings = {
            startWithWeapon: true, startWithArmor: true, startingItems: 2, 
            startingSpells: 2, lootDropRate: 80, maxHandSize: 7, discoveryRolls: true
        };
    
        const newRoom = {
            id: newRoomId,
            hostId: socket.id,
            players: { [socket.id]: newPlayer },
            settings: { ...defaultSettings, ...(customSettings || {}) },
            gameState: {
                phase: 'class_selection',
                gameMode: gameMode || 'Beginner',
                winner: null,
                runScore: 0,
                decks: {},
                discardPiles: { item: [], spell: [], weapon: [], armor: [], worldEvent: [], environmental: [], partyEvent: [] },
                turnOrder: [],
                currentPlayerIndex: -1,
                board: { monsters: [], environment: [] },
                lootPool: [],
                turnCount: 0,
                partyHope: 5, // Starts at neutral
                worldEvents: { currentEvent: null, duration: 0 },
                currentPartyEvent: null,
                skillChallenge: { isActive: false, details: null, currentStage: 0, targetId: null },
                isPaused: false,
                pauseReason: '',
            },
            chatLog: [],
            savedPlayers: {}, // For storing data of disconnected players
            voiceChatters: [], // List of socket IDs in voice chat
        };
    
        newPlayer.role = 'Explorer';
        this.rooms[newRoomId] = newRoom;
        socket.join(newRoomId);
        this.socketToRoom[socket.id] = newRoomId;

        this.createNpcs(newRoom, 3); // Fill the remaining 3 slots with NPCs initially
    
        socket.emit('playerIdentity', { playerId: newPlayer.playerId, roomId: newRoomId });
        this.emitGameState(newRoomId);
    }
    
    joinRoom(socket, { roomId, playerName, accountUpgrades }) {
        const room = this.rooms[roomId];
        if (!room) return socket.emit('actionError', 'Room not found.');
    
        if (room.gameState.phase !== 'class_selection') {
            return socket.emit('actionError', 'Game is already in progress.');
        }
    
        // Find an NPC explorer to replace
        const npcToReplace = Object.values(room.players).find(p => p.isNpc && p.role === 'Explorer');
    
        if (!npcToReplace) {
            return socket.emit('actionError', 'This game lobby is full of human players.');
        }
    
        // Remove the NPC
        delete room.players[npcToReplace.id];

        // Add the new human player
        const newPlayer = this.createPlayerObject(socket.id, playerName, false, accountUpgrades);
        newPlayer.role = 'Explorer';
        room.players[socket.id] = newPlayer;
        socket.join(roomId);
        this.socketToRoom[socket.id] = roomId;
        
        socket.emit('playerIdentity', { playerId: newPlayer.playerId, roomId: roomId });
        this.emitGameState(roomId);
    }

    // --- 3.3. Game Lifecycle ---
    startGame(socket) {
        const room = this.findRoomBySocket(socket);
        // CRITICAL FIX: Add guard to prevent function from running more than once.
        if (!room || socket.id !== room.hostId || room.gameState.phase === 'started') {
            return;
        }

        const humanPlayers = Object.values(room.players).filter(p => !p.isNpc);
        if (!humanPlayers.every(p => p.class)) {
            return socket.emit('actionError', 'All players must select a class before starting.');
        }

        this.initializeDecks(room);

        // REFACTORED LOOP: Initialize each player fully in a single pass.
        Object.values(room.players).forEach(p => {
            // Explorers get a starting loadout.
            if (p.role === 'Explorer') {
                this.dealStartingLoadout(room, p);
            }
            // Everyone (including the DM) gets their stats finalized.
            p.stats = this.calculatePlayerStats(p, room.gameState.partyHope);
            p.stats.currentHp = p.stats.maxHp;
            p.currentAp = p.stats.maxAP;
        });

        // --- Turn Order Logic ---
        const dmId = 'npc-dm';
        const hostId = room.hostId;
        const otherExplorerIds = Object.keys(room.players).filter(id => 
            room.players[id].role === 'Explorer' && id !== hostId
        );
        room.gameState.turnOrder = [dmId, hostId, ...shuffle(otherExplorerIds)];
        
        room.gameState.currentPlayerIndex = -1;
        room.gameState.phase = 'started';
        room.gameState.turnCount = 0;

        // Start the first turn sequence
        this.endCurrentTurn(room.id);
    }

    chooseClass(socket, { classId }) {
        const room = this.findRoomBySocket(socket);
        const player = room?.players[socket.id];
        if (!room || !player || player.class || room.gameState.phase !== 'class_selection') return;

        this.assignClassToPlayer(player, classId, room.gameState.partyHope);
        this.emitGameState(room.id);
    }
    
    createNpcs(room, count) {
        // Always create the DM
        if (!room.players['npc-dm']) {
            const dmNpc = this.createPlayerObject('npc-dm', 'DM', true);
            dmNpc.role = 'DM';
            room.players[dmNpc.id] = dmNpc;
        }

        const npcNames = ["Grok", "Lyra", "Finn"];
        const availableClasses = Object.keys(gameData.classes);
        for (let i = 0; i < count; i++) {
            const name = npcNames[i % npcNames.length];
            const npcId = `npc-${name.toLowerCase()}-${i}`;
            const npc = this.createPlayerObject(npcId, name, true);
            npc.role = 'Explorer';
            const randomClassId = availableClasses[Math.floor(Math.random() * availableClasses.length)];
            this.assignClassToPlayer(npc, randomClassId, room.gameState.partyHope);
            room.players[npc.id] = npc;
        }
    }

    initializeDecks(room) {
        // Helper to ensure all cards get a unique, server-assigned ID.
        const createDeck = (cardArray) => cardArray.map(c => ({ ...c, id: this.generateUniqueCardId() }));
        
        room.gameState.decks = {
            item: shuffle(createDeck(gameData.itemCards)),
            spell: shuffle(createDeck(gameData.spellCards)),
            weapon: shuffle(createDeck(gameData.weaponCards)),
            armor: shuffle(createDeck(gameData.armorCards)),
            worldEvent: shuffle(createDeck(gameData.worldEventCards)),
            environmental: shuffle(createDeck(gameData.environmentalCards)),
            partyEvent: shuffle(createDeck(gameData.partyEventCards)),
            monster: {
                tier1: shuffle(createDeck(gameData.monsterTiers.tier1)),
                tier2: shuffle(createDeck(gameData.monsterTiers.tier2)),
                tier3: shuffle(createDeck(gameData.monsterTiers.tier3)),
            }
        };
        // The treasure deck is a combined pool for generating magical loot.
        room.gameState.decks.treasure = shuffle([...gameData.weaponCards, ...gameData.armorCards]);
    }
    
    _getDiscardPileForCard(room, card) {
        const type = (card.type || 'item').toLowerCase();
        if (type.includes('weapon')) return room.gameState.discardPiles.weapon;
        if (type.includes('armor')) return room.gameState.discardPiles.armor;
        if (type.includes('spell')) return room.gameState.discardPiles.spell;
        // Default to item for consumables, scrolls, etc.
        return room.gameState.discardPiles.item;
    }

    // Handles giving a card to a player, accounting for hand size limits.
    _giveCardToPlayer(room, player, card) {
        if (!card) return;
        const discardPile = this._getDiscardPileForCard(room, card);
    
        if (player.hand.length >= room.settings.maxHandSize) {
            if (player.isNpc) {
                // NPC LOGIC: Automatically discard the oldest card (at index 0) to make room.
                const discardedCard = player.hand.shift();
                const oldCardDiscardPile = this._getDiscardPileForCard(room, discardedCard);
                oldCardDiscardPile.push(discardedCard);
                player.hand.push(card);
                 room.chatLog.push({ type: 'system', text: `${player.name}'s hand was full. Discarded ${discardedCard.name} for ${card.name}.`, timestamp: Date.now() });

            } else {
                const playerSocket = io.sockets.sockets.get(player.id);
                if (playerSocket) {
                    // HUMAN LOGIC: Prompt connected player to choose.
                    playerSocket.emit('chooseToDiscard', { newCard: card, currentHand: player.hand });
                } else {
                    // Fallback for disconnected humans: Discard the new card to prevent game stall.
                    discardPile.push(card);
                    room.chatLog.push({ type: 'system', text: `${player.name}'s hand was full and they are disconnected. '${card.name}' was discarded.`, timestamp: Date.now() });
                }
            }
        } else {
            player.hand.push(card);
        }
    }

    dealStartingLoadout(room, player) {
        const { settings } = room;
        
        // Equips a weapon/armor directly from the class-appropriate deck.
        const dealAndEquip = (type) => {
            const card = this.drawCardFromDeck(room.id, type, player.class);
            if (card) player.equipment[type] = card;
        };
    
        if (settings.startWithWeapon) dealAndEquip('weapon');
        if (settings.startWithArmor) dealAndEquip('armor');
    
        // Give player starting items from the item deck based on settings
        for (let i = 0; i < (settings.startingItems || 0); i++) {
            const card = this.drawCardFromDeck(room.id, 'item');
            if (card) this._giveCardToPlayer(room, player, card);
        }
    
        // Give player starting spells from the spell deck based on settings
        for (let i = 0; i < (settings.startingSpells || 0); i++) {
            const card = this.drawCardFromDeck(room.id, 'spell');
            if (card) this._giveCardToPlayer(room, player, card);
        }
    }

    drawCardFromDeck(roomId, deckName, playerClass = null) {
        const room = this.rooms[roomId];
        if (!room) return null;
    
        let deck;
        let discardPile;
        let deckPath = deckName.split('.');
    
        // Navigate nested deck structure
        let currentDeckLevel = room.gameState.decks;
        for (const key of deckPath) {
            currentDeckLevel = currentDeckLevel?.[key];
        }
        deck = currentDeckLevel;
    
        // Find corresponding discard pile (simplified for now, assumes top-level discard piles)
        const discardKey = deckPath[0];
        discardPile = room.gameState.discardPiles[discardKey];
    
        if (!deck) {
            console.error(`[DECK ERROR] Deck not found: ${deckName}`);
            return null;
        }
    
        // BEST PRACTICE: Infinite Decks
        if (deck.length === 0) {
            if (discardPile && discardPile.length > 0) {
                room.chatLog.push({ type: 'system', text: `The ${deckName} deck ran out and is being reshuffled.`, timestamp: Date.now() });
                deck.push(...shuffle(discardPile));
                discardPile.length = 0; // Clear the discard pile
            } else {
                // If both are empty, there are no more cards of this type.
                return null;
            }
        }
        
        let cardToDraw;
        // For weapons/armor, try to find a class-appropriate item first.
        if (playerClass && (deckName === 'weapon' || deckName === 'armor' || deckName === 'treasure')) {
            const suitableCardIndex = deck.findIndex(card => !card.class || card.class.includes("Any") || card.class.includes(playerClass));
            if (suitableCardIndex !== -1) {
                cardToDraw = deck.splice(suitableCardIndex, 1)[0];
            } else {
                cardToDraw = deck.pop(); // Fallback to any card if no specific one is found
            }
        } else {
            cardToDraw = deck.pop();
        }
        
        return JSON.parse(JSON.stringify(cardToDraw)); // Return a deep copy
    }

    // --- 3.4. Player Setup ---
    assignClassToPlayer(player, classId, partyHope) {
        const classData = gameData.classes[classId];
        if (!classData || !player) return;
        player.class = classId;
        player.stats = this.calculatePlayerStats(player, partyHope);
    }
    
    /**
     * Recalculates all of a player's stats from scratch.
     * This is the single source of truth for player stats, called whenever equipment or status effects change.
     * Order of operations: Class Base Stats -> Account Upgrades -> Equipment Bonuses -> Status Effect Bonuses -> Hope Bonuses.
     */
    calculatePlayerStats(player, partyHope) {
        const initialStats = { maxHp: 0, currentHp: player.stats.currentHp || 0, damageBonus: 0, shieldBonus: 0, ap: 0, maxAP: 0, shieldHp: player.stats.shieldHp || 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0, hitBonus: 0 };
        if (!player.class) {
            player.baseStats = {};
            player.statBonuses = {};
            return initialStats;
        }
    
        const classData = gameData.classes[player.class];
        const baseStats = { ...classData.stats, maxHp: classData.baseHp, damageBonus: classData.baseDamageBonus, shieldBonus: classData.baseShieldBonus, ap: classData.baseAP, hitBonus: 0 };
        
        // 1. Apply persistent account upgrades to base stats
        const accountBonuses = player.accountUpgrades?.[player.class] || {};
        Object.keys(accountBonuses).forEach(stat => {
            baseStats[stat] = (baseStats[stat] || 0) + accountBonuses[stat];
        });
        player.baseStats = baseStats;
    
        const bonuses = { maxHp: 0, damageBonus: 0, shieldBonus: 0, ap: 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0, hitBonus: 0 };
    
        // 2. Add bonuses from equipped items
        for (const item of Object.values(player.equipment)) {
            if (item?.effect?.bonuses) {
                Object.keys(item.effect.bonuses).forEach(key => {
                    bonuses[key] = (bonuses[key] || 0) + item.effect.bonuses[key];
                });
            }
        }
        
        // 3. Add bonuses from active status effects
        for (const effect of player.statusEffects) {
            if (effect.bonuses) {
                Object.keys(effect.bonuses).forEach(key => {
                    bonuses[key] = (bonuses[key] || 0) + effect.bonuses[key];
                });
            }
        }
        player.statBonuses = bonuses;
    
        // 4. Sum base stats and all bonuses for the final stats
        const totalStats = {};
        const allStatKeys = new Set([...Object.keys(baseStats), ...Object.keys(bonuses)]);
        
        allStatKeys.forEach(key => {
            totalStats[key] = (baseStats[key] || 0) + (bonuses[key] || 0);
        });

        // 5. Apply Party Hope bonus/penalty
        if (partyHope >= 9) totalStats.hitBonus += 1; // Inspired
        else if (partyHope <= 2) totalStats.hitBonus -= 1; // Despairing
    
        totalStats.maxAP = totalStats.ap;
        totalStats.currentHp = player.stats.currentHp > 0 ? Math.min(player.stats.currentHp, totalStats.maxHp) : totalStats.maxHp;
        totalStats.shieldHp = player.stats.shieldHp || 0;
    
        return totalStats;
    }

    equipItem(socket, { cardId }) {
        const room = this.findRoomBySocket(socket);
        const player = room?.players[socket.id];
        if (!room || !player || player.currentAp < 1) return;
    
        const cardIndex = player.hand.findIndex(c => c.id === cardId);
        if (cardIndex === -1) return;
    
        const cardToEquip = player.hand[cardIndex];
        const itemType = (cardToEquip.type || '').toLowerCase();
        if (itemType !== 'weapon' && itemType !== 'armor') return;
    
        player.currentAp -= 1;
    
        const currentlyEquipped = player.equipment[itemType];
        player.equipment[itemType] = player.hand.splice(cardIndex, 1)[0];
    
        if (currentlyEquipped) {
            // BEST PRACTICE: Don't discard, return to hand.
            this._giveCardToPlayer(room, player, currentlyEquipped);
        }
    
        player.stats = this.calculatePlayerStats(player, room.gameState.partyHope);
        this.emitGameState(room.id);
    }

    discardCard(socket, { cardId }) {
        const room = this.findRoomBySocket(socket);
        const player = room?.players[socket.id];
        if (!room || !player) return;
    
        const cardIndex = player.hand.findIndex(c => c.id === cardId);
        if (cardIndex === -1) return;
    
        const card = player.hand.splice(cardIndex, 1)[0];
        const discardPile = this._getDiscardPileForCard(room, card);
        discardPile.push(card);
    
        room.chatLog.push({ type: 'system', text: `${player.name} discarded ${card.name}.`, timestamp: Date.now() });
        this.emitGameState(room.id);
    }
    
    _addXpToPlayer(room, player, xpAmount) {
        if (!player || xpAmount <= 0) return;
        player.xp += xpAmount;
        room.chatLog.push({ type: 'system-good', text: `${player.name} gained ${xpAmount} XP!`, timestamp: Date.now() });
        
        while (player.xp >= player.xpToNextLevel) {
            player.level++;
            player.xp -= player.xpToNextLevel;
            player.xpToNextLevel = Math.floor(player.xpToNextLevel * 1.5); // Increase XP requirement for next level

            // Level up benefits
            player.stats.currentHp = player.stats.maxHp; // Full heal
            const classData = gameData.classes[player.class];
            if (classData && classData.primaryStat) {
                // Apply permanent stat boost for the run
                if (!player.accountUpgrades[player.class]) player.accountUpgrades[player.class] = {};
                const primaryStat = classData.primaryStat;
                player.accountUpgrades[player.class][primaryStat] = (player.accountUpgrades[player.class][primaryStat] || 0) + 1;
            }
            player.stats = this.calculatePlayerStats(player, room.gameState.partyHope); // Recalculate stats with the new bonus

            room.chatLog.push({ type: 'system-good', playerName: player.name, text: `${player.name} has reached Level ${player.level}! Stats increased and fully healed!`, timestamp: Date.now() });
        }
    }

    // --- 3.5. Turn Management ---
    endCurrentTurn(roomId) {
        const room = this.rooms[roomId];
        if (!room || room.gameState.phase !== 'started') return;

        // --- STABILITY FIX: Hard stop the turn cycle if the game is over ---
        if (room.gameState.winner) {
            console.log(`[GAME ENDED] Turn cycle stopped for room ${roomId}.`);
            return;
        }

        const explorers = Object.values(room.players).filter(p => p.role === 'Explorer');
        
        // Check for win/loss conditions
        if (explorers.every(p => p.isDowned)) {
            room.gameState.winner = 'DM';
            io.to(roomId).emit('gameOver', { winner: 'DM', score: room.gameState.runScore });
            return;
        }
        
        // This is a placeholder win condition. A real game would have a more complex trigger.
        if (room.gameState.board.monsters.some(m => m.isBoss && m.currentHp <= 0)) {
            room.gameState.winner = 'Explorers';
            io.to(roomId).emit('gameOver', { winner: 'Explorers', score: room.gameState.runScore });
            return;
        }

        let nextPlayerIndex = (room.gameState.currentPlayerIndex + 1) % room.gameState.turnOrder.length;
        let nextPlayer = room.players[room.gameState.turnOrder[nextPlayerIndex]];
        
        // Skip downed or disconnected players
        let attempts = 0;
        while ((nextPlayer.isDowned || nextPlayer.disconnected) && attempts < room.gameState.turnOrder.length) {
            nextPlayerIndex = (nextPlayerIndex + 1) % room.gameState.turnOrder.length;
            nextPlayer = room.players[room.gameState.turnOrder[nextPlayerIndex]];
            attempts++;
        }
        if (attempts >= room.gameState.turnOrder.length) { // All players are down/disconnected
            room.gameState.winner = 'DM';
            io.to(roomId).emit('gameOver', { winner: 'DM', score: room.gameState.runScore });
            return;
        }

        room.gameState.currentPlayerIndex = nextPlayerIndex;
        if (nextPlayer.id === 'npc-dm') {
            room.gameState.turnCount++;
        }
        nextPlayer.hasTakenFirstTurn = true;

        this.startNewTurn(room, nextPlayer);
    }
    
    startNewTurn(room, player) {
        // Reset AP and turn-based flags
        player.currentAp = player.stats.maxAP;
        player.usedAbilityThisTurn = false;
        
        // Handle Shield HP decay
        if (player.stats.shieldHp > 0) {
            player.stats.shieldHp = 0; // Shield HP is lost at the start of the next turn
        }

        // Handle status effects
        player.statusEffects.forEach(effect => {
            if (effect.trigger === 'start' && effect.damage) {
                const damage = this.rollDice(effect.damage);
                player.stats.currentHp -= damage;
                room.chatLog.push({ type: 'combat', text: `${player.name} takes ${damage} damage from ${effect.name}.`, timestamp: Date.now() });
            }
            effect.duration--;
        });
        player.statusEffects = player.statusEffects.filter(e => e.duration > 0);
        
        // Handle World Event duration
        if (room.gameState.worldEvents.duration > 0) {
            room.gameState.worldEvents.duration--;
            if (room.gameState.worldEvents.duration === 0) {
                room.chatLog.push({ type: 'system', text: `The world event '${room.gameState.worldEvents.currentEvent.name}' has ended.`, timestamp: Date.now() });
                room.gameState.worldEvents.currentEvent = null;
            }
        }

        io.to(room.id).emit('turnStarted', { playerId: player.id });
        
        if (player.isNpc) {
            setTimeout(() => this.takeNpcTurn(room, player), 1500); // Delay for feel
        }
        
        this.emitGameState(room.id);
    }

    // --- 3.6. AI Logic ---
    takeNpcTurn(room, npc) {
        if (npc.role === 'DM') {
            this.takeDmTurn(room, npc);
        } else if (npc.role === 'Explorer') {
            this.takeExplorerNpcTurn(room, npc);
        }
    }
    
    takeDmTurn(room, dm) {
        // --- GAME PACING: Only spawn a monster if the board is empty, and even then, only 50% of the time. ---
        if (room.gameState.board.monsters.length === 0) {
            if (Math.random() < 0.5) { // 50% chance to spawn if board is empty
                const tier = room.gameState.turnCount < 10 ? 'tier1' : (room.gameState.turnCount < 20 ? 'tier2' : 'tier3');
                const monsterCard = this.drawCardFromDeck(room.id, `monster.${tier}`);
                if (monsterCard) {
                    // Infinite Scaling Logic
                    if (room.gameState.turnCount > 20) {
                        const scalingFactor = Math.floor((room.gameState.turnCount - 20) / 10) + 1;
                        monsterCard.name = `Dread ${monsterCard.name}`;
                        monsterCard.maxHp += 10 * scalingFactor;
                        monsterCard.attackBonus += 1 * scalingFactor;
                        monsterCard.xpValue = Math.floor(monsterCard.xpValue * (1 + 0.5 * scalingFactor));
                    }
                    monsterCard.currentHp = monsterCard.maxHp;
                    monsterCard.id = `monster-${this.generateUniqueCardId()}`;
                    room.gameState.board.monsters.push(monsterCard);
                    const spawnMessage = gameData.npcDialogue.dm.playMonster[Math.floor(Math.random() * gameData.npcDialogue.dm.playMonster.length)];
                    room.chatLog.push({ type: 'dm', text: `${spawnMessage} A ${monsterCard.name} appears!`, timestamp: Date.now() });
                }
            } else {
                 room.chatLog.push({ type: 'dm', text: "An eerie silence fills the air... for now.", timestamp: Date.now() });
            }
        } else {
            // If monsters are on the board, they all act.
            room.gameState.board.monsters.forEach(monster => {
                const targetablePlayers = Object.values(room.players).filter(p => p.role === 'Explorer' && !p.isDowned);
                if (targetablePlayers.length > 0) {
                    const target = targetablePlayers[Math.floor(Math.random() * targetablePlayers.length)];
                    this.resolveAttack(room, monster, target);
                }
            });
        }
        this.endCurrentTurn(room.id);
    }
    
    takeExplorerNpcTurn(room, npc) {
        // Simple AI: Use best attack on a random monster. If low on HP, use a healing item.
        const monsters = room.gameState.board.monsters;
        
        const canAttack = npc.currentAp >= 1 && monsters.length > 0;
        const needsHealing = npc.stats.currentHp < npc.stats.maxHp / 2;
        const healingPotion = npc.hand.find(c => c.name.includes("Healing Potion"));

        if (needsHealing && healingPotion && npc.currentAp >= healingPotion.apCost) {
            this.resolveUseConsumable(room, npc, healingPotion, npc);
        } else if (canAttack) {
            const weapon = npc.equipment.weapon || { name: 'Unarmed Strike', type: 'Weapon', apCost: 1, effect: { dice: '1d4' } };
            const target = monsters[Math.floor(Math.random() * monsters.length)];
            this.resolveAttack(room, npc, target, weapon);
        } else {
             this.resolveGuard(room, npc);
        }
        
        setTimeout(() => this.endCurrentTurn(room.id), 1000); // Give a second before ending turn
    }
    
    // --- 3.7. Action Resolution ---
    resolvePlayerAction(socket, payload) {
        try {
            const room = this.findRoomBySocket(socket);
            const player = room?.players[socket.id];
            if (!room || !player) return socket.emit('diceRollError'); // Use a generic error

            switch (payload.action) {
                case 'attack':
                    const weaponCard = Object.values(player.equipment).find(c => c && c.id === payload.cardId) || 
                                     (payload.cardId === 'unarmed' ? { name: 'Unarmed Strike', type: 'Weapon', apCost: 1, effect: { dice: '1d4' } } : null);
                    const target = room.gameState.board.monsters.find(m => m.id === payload.targetId);
                    if (weaponCard && target) {
                        this.resolveAttack(room, player, target, weaponCard, payload.narrative);
                    }
                    break;
                case 'resolveAttackRoll':
                    this.resolveAttackRoll(room, player, payload.weaponId, payload.targetId);
                    break;
                case 'resolveDamageRoll':
                    this.resolveDamageRoll(room, player, payload.weaponId, payload.targetId);
                    break;
                case 'useConsumable':
                     const consumable = player.hand.find(c => c.id === payload.cardId);
                     const consumeTarget = room.players[payload.targetId] || room.gameState.board.monsters.find(m => m.id === payload.targetId);
                     if(consumable && consumeTarget) this.resolveUseConsumable(room, player, consumable, consumeTarget);
                     break;
                case 'castSpell':
                     const spell = player.hand.find(c => c.id === payload.cardId);
                     const spellTarget = room.players[payload.targetId] || room.gameState.board.monsters.find(m => m.id === payload.targetId);
                     if(spell) this.resolveCastSpell(room, player, spell, spellTarget);
                     break;
                case 'guard': this.resolveGuard(room, player); break;
                case 'respite': this.resolveRespite(room, player); break;
                case 'rest': this.resolveRest(room, player); break;
                case 'useAbility':
                    const classData = gameData.classes[player.class];
                    if (classData && classData.ability.name === payload.abilityName) this.resolveUseAbility(room, player, classData.ability);
                    break;
                case 'claimLoot':
                     const lootItem = room.gameState.lootPool.find(c => c.id === payload.itemId);
                     const targetPlayer = room.players[payload.targetPlayerId];
                     if (lootItem && targetPlayer) this.resolveClaimLoot(room, player, lootItem, targetPlayer);
                     break;
                case 'discardCard':
                    this.discardCard(socket, { cardId: payload.cardId });
                    break;
                case 'chooseNewCardDiscard':
                    this.resolveChooseNewCardDiscard(room, player, payload.newCard, payload.cardToDiscardId);
                    break;
                case 'resolveDiscovery':
                    this.resolveDiscoveryChoice(room, player, payload.keptItemId);
                    break;
                case 'resolveDiscoveryRoll':
                    this.resolveDiscoveryRoll(room, player);
                    break;
                case 'resolveSkillCheck':
                    this.resolveSkillCheck(room, player);
                    break;
                case 'resolveSkillCheckRoll':
                    this.resolveSkillCheckRoll(room, player, payload);
                    break;
                case 'resolveSkillInteraction':
                    this.resolveSkillInteraction(room, player, payload.cardId, payload.interactionName);
                    break;
            }
        } catch (error) {
            console.error(`[ACTION FAILED] Error in resolvePlayerAction for ${socket.id}:`, error);
            socket.emit('actionError', 'An unexpected server error occurred.');
            socket.emit('diceRollError'); // Also clear any pending dice rolls on the client
        }
    }
    
    resolveAttack(room, attacker, target, weaponCard, narrative = null) {
        const isPlayerAttacker = !!attacker.class;
    
        if (isPlayerAttacker) {
            if (attacker.currentAp < (weaponCard.apCost || 1)) return;
            attacker.currentAp -= (weaponCard.apCost || 1);
            if (narrative) {
                room.chatLog.push({ type: 'narrative', playerName: attacker.name, playerId: attacker.id, text: escapeHtml(narrative), timestamp: Date.now() });
            }
        }
        
        // Broadcast the roll prompt to the entire room
        io.to(room.id).emit('promptAttackRoll', {
            rollerId: isPlayerAttacker ? attacker.id : 'npc-dm',
            rollerName: attacker.name,
            title: `Attack Roll: ${attacker.name} vs ${target.name}`,
            description: `Using ${weaponCard.name}.`,
            dice: '1d20',
            bonus: isPlayerAttacker ? attacker.stats.hitBonus + attacker.stats.damageBonus : attacker.attackBonus,
            targetAC: isPlayerAttacker ? target.requiredRollToHit : target.stats.shieldBonus + 10,
            weaponId: weaponCard.id,
            targetId: target.id
        });
    }

    resolveAttackRoll(room, player, weaponId, targetId) {
        try {
            const attacker = player; // In this context, the player is always the attacker
            const target = room.gameState.board.monsters.find(m => m.id === targetId);
            const weapon = Object.values(attacker.equipment).find(c => c && c.id === weaponId) || (weaponId === 'unarmed' ? { name: 'Unarmed Strike', effect: { dice: '1d4' }} : null);
            if (!attacker || !target || !weapon) return io.to(room.id).emit('diceRollError');
    
            const roll = this.rollDice('1d20');
            const bonus = attacker.stats.hitBonus + attacker.stats.damageBonus;
            const total = roll + bonus;
            const targetAC = target.requiredRollToHit;
            const outcome = total >= targetAC ? "Hit" : "Miss";
    
            room.chatLog.push({ type: 'combat', rollerName: attacker.name, rollerId: attacker.id, text: `${attacker.name} attacks ${target.name} with ${weapon.name}... It's a ${outcome}! (Rolled ${roll} + ${bonus} vs AC ${targetAC})`, timestamp: Date.now() });
    
            io.to(room.id).emit('attackResolved', { roll, bonus, total, targetAC, outcome });
    
            if (outcome === 'Hit') {
                io.to(room.id).emit('promptDamageRoll', {
                    rollerId: attacker.id,
                    rollerName: attacker.name,
                    title: `Damage Roll: ${weapon.name}`,
                    description: `Rolling for damage against ${target.name}.`,
                    dice: weapon.effect.dice,
                    bonus: attacker.stats.damageBonus,
                    weaponId: weapon.id,
                    targetId: target.id
                });
            } else {
                this.emitGameState(room.id);
            }
        } catch(e) {
            console.error("Error in resolveAttackRoll", e);
            io.to(room.id).emit('diceRollError');
        }
    }

    resolveDamageRoll(room, player, weaponId, targetId) {
        try {
            const attacker = player;
            const target = room.gameState.board.monsters.find(m => m.id === targetId);
            const weapon = Object.values(attacker.equipment).find(c => c && c.id === weaponId) || (weaponId === 'unarmed' ? { name: 'Unarmed Strike', effect: { dice: '1d4' }} : null);
            if (!attacker || !target || !weapon) return io.to(room.id).emit('diceRollError');
    
            const damageRoll = this.rollDice(weapon.effect.dice);
            const damageBonus = attacker.stats.damageBonus;
            const totalDamage = damageRoll + damageBonus;
    
            target.currentHp -= totalDamage;
            const wasDefeated = target.currentHp <= 0;
            let logText = `${attacker.name} deals ${totalDamage} damage to ${target.name} with ${weapon.name}!`;
    
            if (wasDefeated) {
                logText += ` ${target.name} has been defeated!`;
                room.gameState.runScore += 10;
                this._addXpToPlayer(room, attacker, target.xpValue || 10);
                room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.id !== target.id);
                this.checkForLootDrop(room, target);
            }
    
            room.chatLog.push({ type: 'combat-hit', rollerName: attacker.name, rollerId: attacker.id, text: logText, timestamp: Date.now() });
    
            io.to(room.id).emit('damageResolved', { damageRoll, damageBonus, totalDamage, wasDefeated });
            this.emitGameState(room.id);
        } catch(e) {
            console.error("Error in resolveDamageRoll", e);
            io.to(room.id).emit('diceRollError');
        }
    }

    resolveUseConsumable(room, player, card, target) {
        if (player.currentAp < (card.apCost || 1)) return;
        player.currentAp -= (card.apCost || 1);
    
        const cardIndex = player.hand.findIndex(c => c.id === card.id);
        if (cardIndex !== -1) {
            player.hand.splice(cardIndex, 1);
            const discardPile = this._getDiscardPileForCard(room, card);
            discardPile.push(card);
        }
    
        const effect = card.effect;
        let logText = `${player.name} uses ${card.name}`;
        if (target.id !== player.id) logText += ` on ${target.name}`;
        logText += '.';
    
        if (effect.type === 'heal') {
            const healing = this.rollDice(effect.dice);
            target.stats.currentHp = Math.min(target.stats.maxHp, target.stats.currentHp + healing);
            logText += ` ${target.name} heals for ${healing} HP.`;
        }
        // ... more consumable effects here
    
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
        target.stats = this.calculatePlayerStats(target, room.gameState.partyHope); // Recalculate stats for target
        this.emitGameState(room.id);
    }
    
    resolveCastSpell(room, player, card, target) {
        if (player.currentAp < (card.apCost || 1)) return;
        player.currentAp -= (card.apCost || 1);

        // Gameplay Change: Spells are not discarded on use.
        // const cardIndex = player.hand.findIndex(c => c.id === card.id);
        // if (cardIndex !== -1) {
        //     player.hand.splice(cardIndex, 1);
        //     const discardPile = this._getDiscardPileForCard(room, card);
        //     discardPile.push(card);
        // }
    
        const effect = card.effect;
        let logText = `${player.name} casts ${card.name}`;
         if (target) logText += ` on ${target.name}`;
        logText += '.';
    
        if (effect.type === 'damage') {
             const damage = this.rollDice(effect.dice);
             target.currentHp -= damage;
             logText += ` It deals ${damage} damage!`;
             if(target.currentHp <= 0) {
                 logText += ` ${target.name} is defeated!`;
                 room.gameState.runScore += 10;
                 this._addXpToPlayer(room, player, target.xpValue || 10);
                 room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.id !== target.id);
                 this.checkForLootDrop(room, target);
             }
        } else if (effect.type === 'heal') {
            const healing = this.rollDice(effect.dice);
            target.stats.currentHp = Math.min(target.stats.maxHp, target.stats.currentHp + healing);
            logText += ` ${target.name} heals for ${healing} HP.`;
            target.stats = this.calculatePlayerStats(target, room.gameState.partyHope);
        }
        // ... more spell effects
    
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
        this.emitGameState(room.id);
    }
    
    resolveGuard(room, player) {
        if (player.currentAp < gameData.actionCosts.guard) return;
        player.currentAp -= gameData.actionCosts.guard;
        player.stats.shieldHp += player.stats.shieldBonus;
        room.chatLog.push({ type: 'action', playerName: player.name, text: `${player.name} takes a guarded stance, gaining ${player.stats.shieldBonus} Shield HP.`, timestamp: Date.now() });
        this.emitGameState(room.id);
    }

    resolveRespite(room, player) {
        if (player.currentAp < gameData.actionCosts.briefRespite) return;
        player.currentAp -= gameData.actionCosts.briefRespite;
        const healing = this.rollDice('1d4');
        player.stats.currentHp = Math.min(player.stats.maxHp, player.stats.currentHp + healing);
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: `${player.name} takes a brief respite and heals for ${healing} HP.`, timestamp: Date.now() });
        this.emitGameState(room.id);
    }

    resolveRest(room, player) {
        if (player.currentAp < gameData.actionCosts.fullRest) return;
        player.currentAp -= gameData.actionCosts.fullRest;
        const classData = gameData.classes[player.class];
        const healing = classData ? this.rollDice(`${classData.healthDice}d4`) : 0;
        player.stats.currentHp = Math.min(player.stats.maxHp, player.stats.currentHp + healing);
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: `${player.name} takes a full rest and heals for ${healing} HP.`, timestamp: Date.now() });
        this.emitGameState(room.id);
    }
    
    resolveUseAbility(room, player, ability) {
        if (player.currentAp < ability.apCost || player.usedAbilityThisTurn) return;
        player.currentAp -= ability.apCost;
        player.usedAbilityThisTurn = true;
        // Logic for specific abilities would go here...
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: `${player.name} uses ${ability.name}!`, timestamp: Date.now() });
        this.emitGameState(room.id);
    }
    
    // --- 3.8. Loot & Item Generation ---
    checkForLootDrop(room, monster) {
        if (Math.random() * 100 < room.settings.lootDropRate) {
            const tier = monster.tier || 1; // Assume tier 1 if not specified
            const baseItem = this.drawCardFromDeck(room.id, 'treasure');
            if (baseItem) {
                const magicalItem = this.generateMagicalItem(baseItem, tier);
                room.gameState.lootPool.push(magicalItem);
                room.chatLog.push({ type: 'system-good', text: `${monster.name} dropped a magical item: ${magicalItem.name}!`, timestamp: Date.now() });
            }
        }
    }
    
    generateMagicalItem(baseItem, tier) {
        const newItem = { ...baseItem, id: this.generateUniqueCardId(), bonuses: { ...(baseItem.bonuses || {}) } };
        const possibleAffixes = gameData.magicalAffixes.filter(affix => affix.tier <= tier && affix.types.includes(baseItem.type.toLowerCase()));
        
        if (possibleAffixes.length > 0) {
            const affix = possibleAffixes[Math.floor(Math.random() * possibleAffixes.length)];
            newItem.name = `${affix.name} ${newItem.name}`;
            newItem.rarity = affix.tier === 1 ? 'Uncommon' : (affix.tier === 2 ? 'Rare' : 'Legendary');
            if (!newItem.effect) newItem.effect = { bonuses: {} };
            if (!newItem.effect.bonuses) newItem.effect.bonuses = {};
            Object.assign(newItem.effect.bonuses, affix.bonuses);
        }
        
        return newItem;
    }

    resolveClaimLoot(room, claimingPlayer, item, targetPlayer) {
        const itemIndex = room.gameState.lootPool.findIndex(i => i.id === item.id);
        if (itemIndex === -1) return;
    
        room.gameState.lootPool.splice(itemIndex, 1);
        room.chatLog.push({ type: 'system-good', playerName: claimingPlayer.name, text: `${claimingPlayer.name} gives ${item.name} to ${targetPlayer.name}.`, timestamp: Date.now() });
    
        this._giveCardToPlayer(room, targetPlayer, item);
        this.emitGameState(room.id);
    }
    
    resolveChooseNewCardDiscard(room, player, newCard, cardToDiscardId) {
        const discardFromHand = player.hand.find(c => c.id === cardToDiscardId);

        if (discardFromHand) {
            const cardIndex = player.hand.findIndex(c => c.id === cardToDiscardId);
            const discardedCard = player.hand.splice(cardIndex, 1)[0];
            const discardPile = this._getDiscardPileForCard(room, discardedCard);
            discardPile.push(discardedCard);
            player.hand.push(newCard);
        } else { // The card to discard must be the new card
            const discardPile = this._getDiscardPileForCard(room, newCard);
            discardPile.push(newCard);
        }
        
        this.emitGameState(room.id);
    }
    
    resolveDiscoveryChoice(room, player, keptItemId) {
        if (!player.isResolvingDiscovery || !player.discoveryItem) return;

        const newCard = player.discoveryItem;
        const itemType = newCard.type.toLowerCase();
        const oldCard = player.equipment[itemType];

        const keptCard = keptItemId === newCard.id ? newCard : oldCard;
        const returnedCard = keptItemId === newCard.id ? oldCard : newCard;

        player.equipment[itemType] = keptCard;
        if (returnedCard) {
            // BEST PRACTICE: Return the unkept item to the player's hand.
            this._giveCardToPlayer(room, player, returnedCard);
        }

        player.isResolvingDiscovery = false;
        player.discoveryItem = null;
        player.stats = this.calculatePlayerStats(player, room.gameState.partyHope);
        this.emitGameState(room.id);
    }

    // --- 3.9. Event & Challenge Handling ---
    resolveDiscoveryRoll(room, player) {
        const roll = this.rollDice('1d20');
        io.to(room.id).emit('discoveryRollResolved', { rollerId: player.id, rollerName: player.name, roll });

        if (roll >= 15) { // Success
            const newItem = this.generateMagicalItem(this.drawCardFromDeck(room.id, 'treasure'), 2);
            if (newItem) {
                player.isResolvingDiscovery = true;
                player.discoveryItem = newItem;
                io.sockets.sockets.get(player.id)?.emit('promptIndividualDiscovery', { newCard: newItem });
                room.chatLog.push({ type: 'system-good', playerName: player.name, text: `${player.name} discovers a powerful item: ${newItem.name}!`, timestamp: Date.now() });
            }
        } else if (roll >= 10) { // Partial success
            const item = this.drawCardFromDeck(room.id, 'item');
            this._giveCardToPlayer(room, player, item);
            room.chatLog.push({ type: 'system-good', playerName: player.name, text: `${player.name} finds a useful item: ${item.name}!`, timestamp: Date.now() });
        } else { // Failure
             room.chatLog.push({ type: 'system-bad', playerName: player.name, text: `${player.name} finds nothing of interest.`, timestamp: Date.now() });
        }
        this.emitGameState(room.id);
    }

    _getSkillCheckContext(room, player, interactionData) {
        // ROBUSTNESS: This function centralizes finding the source of a skill check.
        if (interactionData) { // From a card interaction
            const card = room.gameState.board.environment.find(c => c.id === interactionData.cardId) ||
                         room.gameState.board.monsters.find(c => c.id === interactionData.cardId);
            const interaction = card?.skillInteractions.find(i => i.name === interactionData.interactionName);
            return { source: interaction, type: 'card' };
        } else if (room.gameState.skillChallenge.isActive) { // From a world event
            const challenge = room.gameState.skillChallenge.details;
            const stage = challenge.stages ? challenge.stages[room.gameState.skillChallenge.currentStage] : challenge;
            return { source: stage, type: 'event' };
        }
        return { source: null, type: null };
    }
    
    resolveSkillCheck(room, player) {
        const { source, type } = this._getSkillCheckContext(room, player);
        if (!source) return;

        io.to(room.id).emit('promptSkillCheckRoll', {
            rollerId: player.id,
            rollerName: player.name,
            title: `Skill Check: ${source.description}`,
            description: `Rolling a ${source.skill.toUpperCase()} check against a DC of ${source.dc}.`,
            dice: '1d20',
            bonus: player.stats[source.skill] || 0,
            targetAC: source.dc,
        });
    }

    resolveSkillCheckRoll(room, player, payload) {
        try {
            const { source, type } = this._getSkillCheckContext(room, player, payload.interactionData);
            if (!source) return io.to(room.id).emit('diceRollError');
    
            const roll = this.rollDice('1d20');
            const bonus = player.stats[source.skill] || 0;
            const total = roll + bonus;
            const outcome = total >= source.dc ? "Success" : "Failure";
    
            let resultText = `${player.name} attempts the check... It's a ${outcome}! (Rolled ${roll} + ${bonus} vs DC ${source.dc})`;
            room.chatLog.push({ type: outcome === 'Success' ? 'action-good' : 'system-bad', rollerName: player.name, text: resultText, timestamp: Date.now() });
            io.to(room.id).emit('skillCheckResolved', { roll, bonus, total, targetAC: source.dc, outcome });
    
            const resultAction = outcome === 'Success' ? source.success : source.failure;
    
            if (resultAction) {
                switch (resultAction.type) {
                    case 'aoe_damage':
                        room.gameState.board.monsters.forEach(m => {
                            const damage = this.rollDice(resultAction.value);
                            m.currentHp -= damage;
                            if (m.currentHp <= 0) this._addXpToPlayer(room, player, m.xpValue);
                        });
                        room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.currentHp > 0);
                        break;
                    case 'self_damage':
                        player.stats.currentHp -= this.rollDice(resultAction.value);
                        break;
                    case 'loot':
                        this.checkForLootDrop(room, { tier: 2 }); // Give a decent item
                        break;
                    case 'apply_vulnerability':
                        // This logic needs a target, which we don't have here. Needs expansion.
                        break;
                }
                 room.chatLog.push({ type: 'system', text: resultAction.text, timestamp: Date.now() });
                 room.gameState.runScore += (outcome === 'Success' ? 5 : -2);
            }
    
            if (type === 'event') {
                 if (outcome === 'Success' && source.stages && room.gameState.skillChallenge.currentStage < source.stages.length - 1) {
                    room.gameState.skillChallenge.currentStage++;
                 } else {
                    room.gameState.skillChallenge.isActive = false;
                 }
            } else if (type === 'card' && source.eventType === 'multi_stage_skill_challenge') {
                 if (outcome === 'Success' && room.gameState.skillChallenge.currentStage < source.stages.length - 1) {
                    room.gameState.skillChallenge.currentStage++;
                 } else {
                     room.gameState.skillChallenge.isActive = false;
                 }
            } else {
                room.gameState.skillChallenge.isActive = false;
            }
    
            this.emitGameState(room.id);
        } catch(e) {
             console.error("Error resolving skill check:", e);
             io.to(room.id).emit('diceRollError');
        }
    }
    
    resolveSkillInteraction(room, player, cardId, interactionName) {
        const card = room.gameState.board.environment.find(c => c.id === cardId) || room.gameState.board.monsters.find(c => c.id === cardId);
        if (!card || !card.skillInteractions) return;
        const interaction = card.skillInteractions.find(i => i.name === interactionName);
        if (!interaction || player.currentAp < interaction.apCost) return;

        player.currentAp -= interaction.apCost;
        
        // This interaction is now the active skill challenge for the player.
        room.gameState.skillChallenge = {
            isActive: true,
            details: interaction,
            currentStage: 0,
            targetId: cardId,
        };

        const firstStage = interaction.stages ? interaction.stages[0] : interaction;

        io.to(room.id).emit('promptSkillCheckRoll', {
            rollerId: player.id,
            rollerName: player.name,
            title: `Skill Check: ${interactionName}`,
            description: firstStage.description || `Rolling a ${firstStage.skill.toUpperCase()} check.`,
            dice: '1d20',
            bonus: player.stats[firstStage.skill] || 0,
            targetAC: firstStage.dc,
            interactionData: { cardId, interactionName }
        });

        this.emitGameState(room.id);
    }
}

// --- 4. SOCKET.IO CONNECTION HANDLING ---
const gameManager = new GameManager();

io.on('connection', (socket) => {
    socket.on('createRoom', (data) => gameManager.createRoom(socket, data));
    socket.on('joinRoom', (data) => gameManager.joinRoom(socket, data));
    socket.on('startGame', () => gameManager.startGame(socket));
    socket.on('chooseClass', (data) => gameManager.chooseClass(socket, data));
    socket.on('equipItem', (data) => gameManager.equipItem(socket, data));
    socket.on('endTurn', () => {
        const room = gameManager.findRoomBySocket(socket);
        if (room) gameManager.endCurrentTurn(room.id);
    });
    socket.on('playerAction', (payload) => gameManager.resolvePlayerAction(socket, payload));
    socket.on('chatMessage', (data) => {
         const room = gameManager.findRoomBySocket(socket);
         if(room && room.players[socket.id]) {
             const message = escapeHtml(data.message).substring(0, 150); // Sanitize and cap length
             room.chatLog.push({ type: 'chat', channel: data.channel, playerId: socket.id, playerName: room.players[socket.id].name, text: message, timestamp: Date.now() });
             gameManager.emitGameState(room.id);
         }
    });

    // Voice Chat Signaling
    socket.on('join-voice-chat', () => {
        const room = gameManager.findRoomBySocket(socket);
        if (room) {
            socket.emit('existing-voice-chatters', room.voiceChatters);
            room.voiceChatters.push(socket.id);
            socket.to(room.id).emit('new-voice-chatter', socket.id);
        }
    });
    socket.on('leave-voice-chat', () => {
        const room = gameManager.findRoomBySocket(socket);
        if (room) {
            room.voiceChatters = room.voiceChatters.filter(id => id !== socket.id);
            socket.to(room.id).emit('voice-chatter-left', socket.id);
        }
    });
    socket.on('webrtc-signal', (payload) => {
        io.to(payload.to).emit('webrtc-signal', { from: socket.id, signal: payload.signal });
    });
});

server.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
