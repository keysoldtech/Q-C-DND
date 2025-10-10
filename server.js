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
    
    parseDiceString(diceString) {
        if (!diceString || typeof diceString !== 'string') return { dice: [], bonus: 0 };
        const dice = [];
        let bonus = 0;
        const parts = diceString.split('+');
        for (const part of parts) {
            const trimmed = part.trim().toLowerCase();
            if (trimmed.includes('d')) {
                const [countStr, sidesStr] = trimmed.split('d');
                const count = parseInt(countStr, 10) || 1; // Default to 1 die if not specified (e.g., "d6")
                const sides = parseInt(sidesStr, 10);
                if (!isNaN(sides)) {
                    for (let i = 0; i < count; i++) {
                        dice.push(`d${sides}`);
                    }
                }
            } else {
                bonus += parseInt(trimmed, 10) || 0;
            }
        }
        return { dice, bonus };
    }

    rollDie(dieString) { // e.g., 'd6', 'd20'
        if (!dieString || !dieString.startsWith('d')) return 0;
        const sides = parseInt(dieString.substring(1), 10);
        if (isNaN(sides)) return 0;
        return Math.floor(Math.random() * sides) + 1;
    }

    rollDice(diceString) { // For quick, non-interactive rolls
        const parsed = this.parseDiceString(diceString);
        let total = parsed.bonus;
        for (const die of parsed.dice) {
            total += this.rollDie(die);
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
            runXp: 0, // Total XP for this run
            xpToNextLevel: 100, // Increased starting XP threshold
            enemiesDefeated: 0,
            accountUpgrades, // Store persistent upgrades
            inRunStatBonuses: { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
            isDowned: false,
            disconnected: false,
            hasTakenFirstTurn: false, // For new player tutorial
            pauseTimer: null,
            replacementTimer: null,
            role: null,
            class: null,
            stats: { maxHp: 0, currentHp: 0, damageBonus: 0, shieldBonus: 0, ap: 0, maxAP: 0, shieldHp: 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0, spellPower: 0, healingPower: 0 },
            baseStats: {},
            statBonuses: {},
            currentAp: 0,
            hand: [],
            equipment: { weapon: null, armor: null },
            statusEffects: [],
            usedAbilityThisTurn: false,
            isResolvingDiscovery: false,
            discoveryItem: null,
            pendingAction: null,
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
                enemiesDefeatedThisRun: 0,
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
        if (!room || socket.id !== room.hostId || room.gameState.phase === 'started') {
            return;
        }

        const humanPlayers = Object.values(room.players).filter(p => !p.isNpc);
        if (!humanPlayers.every(p => p.class)) {
            return socket.emit('actionError', 'All players must select a class before starting.');
        }

        this.initializeDecks(room);

        // Initialize each player fully, calculate stats first for initiative.
        Object.values(room.players).forEach(p => {
            p.stats = this.calculatePlayerStats(p, room.gameState.partyHope);
            if (p.role === 'Explorer') {
                this.dealStartingLoadout(room, p);
            }
        });

        // Recalculate stats after handing out items.
        Object.values(room.players).forEach(p => {
            p.stats = this.calculatePlayerStats(p, room.gameState.partyHope);
            p.stats.currentHp = p.stats.maxHp;
            p.currentAp = p.stats.maxAP;
        });

        // --- Turn Order Logic (Initiative) ---
        const dmId = 'npc-dm';
        const explorers = Object.values(room.players).filter(p => p.role === 'Explorer');
        explorers.sort((a, b) => b.stats.dex - a.stats.dex); // Highest DEX goes first
        room.gameState.turnOrder = [dmId, ...explorers.map(p => p.id)];
        
        room.gameState.currentPlayerIndex = -1;
        room.gameState.phase = 'started';
        room.gameState.turnCount = 0;

        // Start the first turn sequence
        this.moveToNextTurn(room);
    }
    
    chooseClass(socket, { classId }) {
        const room = this.findRoomBySocket(socket);
        const player = room?.players[socket.id];
        if (!room || !player || player.class || room.gameState.phase !== 'class_selection') return;

        this.assignClassToPlayer(player, classId);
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
            this.assignClassToPlayer(npc, randomClassId);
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
    assignClassToPlayer(player, classId) {
        const classData = gameData.classes[classId];
        if (!classData || !player) return;
        player.class = classId;
        player.stats = this.calculatePlayerStats(player, 5); // Start with neutral hope
    }
    
    _modifyPartyHope(room, amount) {
        const currentHope = room.gameState.partyHope;
        const newHope = Math.max(0, Math.min(10, currentHope + amount));
        if (newHope !== currentHope) {
            room.gameState.partyHope = newHope;
            let logText = amount > 0 ? `The party's hope swells!` : `A wave of despair washes over the party.`;
            room.chatLog.push({ type: 'system', text: logText, timestamp: Date.now() });
        }
    }

    calculatePlayerStats(player, partyHope) {
        const initialStats = { maxHp: 0, currentHp: player.stats.currentHp || 0, damageBonus: 0, shieldBonus: 0, ap: 0, maxAP: 0, shieldHp: player.stats.shieldHp || 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0, hitBonus: 0, spellPower: 0, healingPower: 0 };
        if (!player.class) {
            player.baseStats = {};
            player.statBonuses = {};
            return initialStats;
        }
    
        const classData = gameData.classes[player.class];
        const baseStats = { ...classData.stats, maxHp: classData.baseHp, damageBonus: classData.baseDamageBonus, shieldBonus: classData.baseShieldBonus, ap: classData.baseAP, hitBonus: 0 };
        
        const accountBonuses = player.accountUpgrades?.[player.class] || {};
        Object.keys(accountBonuses).forEach(stat => {
            baseStats[stat] = (baseStats[stat] || 0) + accountBonuses[stat];
        });
        player.baseStats = { ...baseStats };
    
        const bonuses = { maxHp: 0, damageBonus: 0, shieldBonus: 0, ap: 0, str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0, hitBonus: 0 };
    
        for (const item of Object.values(player.equipment)) {
            if (item?.effect?.bonuses) {
                Object.keys(item.effect.bonuses).forEach(key => {
                    bonuses[key] = (bonuses[key] || 0) + item.effect.bonuses[key];
                });
            }
        }
        
        for (const effect of player.statusEffects) {
            if (effect.bonuses) {
                Object.keys(effect.bonuses).forEach(key => {
                    bonuses[key] = (bonuses[key] || 0) + effect.bonuses[key];
                });
            }
        }
        player.statBonuses = { ...bonuses };
    
        const totalStats = {};
        const allStatKeys = new Set([...Object.keys(baseStats), ...Object.keys(bonuses), ...Object.keys(player.inRunStatBonuses)]);
        
        allStatKeys.forEach(key => {
            totalStats[key] = (baseStats[key] || 0) + (bonuses[key] || 0) + (player.inRunStatBonuses[key] || 0);
        });

        // --- NEW STAT MECHANICS ---
        const primaryStatValue = totalStats[classData.primaryStat] || 0;
        totalStats.maxHp = baseStats.maxHp + bonuses.maxHp + (totalStats.con * 2 * player.level);
        totalStats.hitBonus = baseStats.hitBonus + bonuses.hitBonus + primaryStatValue;
        totalStats.damageBonus = baseStats.damageBonus + bonuses.damageBonus + totalStats.str;
        totalStats.shieldBonus = baseStats.shieldBonus + bonuses.shieldBonus + totalStats.dex;
        totalStats.spellPower = totalStats.int;
        totalStats.healingPower = totalStats.wis;
        
        if (partyHope >= 9) totalStats.hitBonus += 1;
        else if (partyHope <= 2) totalStats.hitBonus -= 1;
    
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
        if (!player || player.isDowned) return;
        const xpBonus = Math.floor(xpAmount * (player.stats.int * 0.05)); // +5% XP per INT point
        const totalXpGained = xpAmount + xpBonus;
        player.xp += totalXpGained;
        player.runXp += totalXpGained;

        // Instantly notify the client to save their new Account XP total.
        const playerSocket = io.sockets.sockets.get(player.id);
        if (playerSocket) {
            playerSocket.emit('accountXpGained', { amount: totalXpGained });
        }

        if (xpAmount > 0) {
            let logText = `${player.name} gained ${xpAmount} XP.`;
            if (xpBonus > 0) logText += ` (including ${xpBonus} bonus from INT!)`;
            room.chatLog.push({ type: 'system-good', text: logText, timestamp: Date.now() });
        }
        
        if (player.xp >= player.xpToNextLevel && !player.pendingAction) {
            player.pendingAction = { actionType: 'levelUp' };
            room.gameState.isPaused = true;
            room.gameState.pauseReason = `${player.name} is leveling up!`;
            
            if (playerSocket && !player.isNpc) {
                playerSocket.emit('levelUpPrompt', {
                    level: player.level + 1,
                    class: player.class,
                    currentStats: player.stats,
                });
            } else {
                // Auto-level up for disconnected players or NPCs
                const primaryStat = gameData.classes[player.class]?.primaryStat || 'str';
                this.resolveLevelUpChoice(null, { player, room, payload: { stat: primaryStat }});
            }
        }
    }

    // --- 3.5. Turn Management ---
    beginEndOfTurnPhase(room, player) {
        const effectsToSaveAgainst = player.statusEffects.filter(e => e.trigger === 'end' && e.saveDC);
        
        if (effectsToSaveAgainst.length > 0) {
            player.pendingAction = {
                actionType: 'statusSaves',
                saves: effectsToSaveAgainst
            };
            this._startOrContinueStatusSaveSequence(room, player);
        } else {
            this.moveToNextTurn(room);
        }
    }

    moveToNextTurn(room) {
        if (room.gameState.winner) return;
        const explorers = Object.values(room.players).filter(p => p.role === 'Explorer');
        
        const handleGameOver = (winner) => {
            room.gameState.winner = winner;
            this._modifyPartyHope(room, winner === 'Explorers' ? 10 : -10);
            
            explorers.forEach(p => {
                const bonusXp = Math.floor((p.level * 50) + (room.gameState.turnCount * 10) + (p.enemiesDefeated * 5));
                const playerSocket = io.sockets.sockets.get(p.id);
                if (playerSocket) {
                    playerSocket.emit('gameOver', { 
                        winner: winner, 
                        runXp: p.runXp,
                        bonusXp: bonusXp
                    });
                    // Also emit the final xp gain to be saved to localStorage
                    playerSocket.emit('accountXpGained', { amount: bonusXp });
                }
            });
        };
        
        if (explorers.every(p => p.isDowned)) {
            handleGameOver('DM');
            return;
        }
        
        if (room.gameState.board.monsters.some(m => m.isBoss && m.currentHp <= 0)) {
            handleGameOver('Explorers');
            return;
        }

        let nextPlayerIndex = (room.gameState.currentPlayerIndex + 1) % room.gameState.turnOrder.length;
        let nextPlayer = room.players[room.gameState.turnOrder[nextPlayerIndex]];
        
        let attempts = 0;
        while ((nextPlayer.isDowned || nextPlayer.disconnected) && attempts < room.gameState.turnOrder.length) {
            nextPlayerIndex = (nextPlayerIndex + 1) % room.gameState.turnOrder.length;
            nextPlayer = room.players[room.gameState.turnOrder[nextPlayerIndex]];
            attempts++;
        }
        if (attempts >= room.gameState.turnOrder.length) {
            handleGameOver('DM');
            return;
        }

        room.gameState.currentPlayerIndex = nextPlayerIndex;
        if (nextPlayer.id === 'npc-dm') {
            room.gameState.turnCount++;
             // Grant survival XP at the start of each new round
            const survivalXp = 5 + room.gameState.turnCount;
            Object.values(room.players).forEach(p => {
                if(p.role === 'Explorer' && !p.isDowned) {
                    this._addXpToPlayer(room, p, survivalXp);
                }
            });
             if(explorers.some(p => p.pendingAction?.actionType === 'levelUp')) {
                this.emitGameState(room.id);
                return; // Halt turn progression if someone is leveling up. It will be resumed by resolveLevelUpChoice.
            }
        }
        nextPlayer.hasTakenFirstTurn = true;

        this.startNewTurn(room, nextPlayer);
    }
    
    startNewTurn(room, player) {
        player.currentAp = player.stats.maxAP;
        player.usedAbilityThisTurn = false;
        
        if (player.stats.shieldHp > 0) {
            player.stats.shieldHp = 0;
        }

        player.statusEffects.forEach(effect => {
            if (effect.trigger === 'start' && effect.damage) {
                const damage = this.rollDice(effect.damage);
                player.stats.currentHp -= damage;
                room.chatLog.push({ type: 'combat', text: `${player.name} takes ${damage} damage from ${effect.name}.`, timestamp: Date.now() });
            }
            effect.duration--;
        });
        player.statusEffects = player.statusEffects.filter(e => e.duration > 0);
        
        player.stats = this.calculatePlayerStats(player, room.gameState.partyHope);
        
        if (room.gameState.worldEvents.duration > 0) {
            room.gameState.worldEvents.duration--;
            if (room.gameState.worldEvents.duration === 0) {
                room.chatLog.push({ type: 'system', text: `The world event '${room.gameState.worldEvents.currentEvent.name}' has ended.`, timestamp: Date.now() });
                room.gameState.worldEvents.currentEvent = null;
            }
        }

        io.to(room.id).emit('turnStarted', { playerId: player.id });
        
        if (player.isNpc) {
            setTimeout(() => this.takeNpcTurn(room, player), 1500);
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
        // End of turn saves for NPCs are handled after their actions.
        setTimeout(() => {
            if (!room.gameState.isPaused) {
                this.beginEndOfTurnPhase(room, npc)
            }
        }, 1000);
    }
    
    takeDmTurn(room, dm) {
        const maxMonstersOnBoard = 4;
        const currentMonsterCount = room.gameState.board.monsters.length;
        let spawnChance = 0.5; // Base 50% chance to consider spawning.

        if (currentMonsterCount < 2) {
            spawnChance = 0.75; // Increased to 75% if board is sparse
        }

        if (currentMonsterCount < maxMonstersOnBoard && Math.random() < spawnChance) {
            const numToSpawn = Math.random() > 0.8 ? 2 : 1; // 20% chance to spawn two
            
            for (let i = 0; i < numToSpawn; i++) {
                if (room.gameState.board.monsters.length >= maxMonstersOnBoard) break;

                const tier = room.gameState.turnCount < 10 ? 'tier1' : (room.gameState.turnCount < 20 ? 'tier2' : 'tier3');
                const monsterCard = this.drawCardFromDeck(room.id, `monster.${tier}`);
                if (monsterCard) {
                    if (room.gameState.turnCount > 20) {
                        const scalingFactor = Math.floor((room.gameState.turnCount - 20) / 10) + 1;
                        monsterCard.name = `Dread ${monsterCard.name}`;
                        monsterCard.maxHp += 10 * scalingFactor;
                        monsterCard.attackBonus += 1 * scalingFactor;
                        monsterCard.xpValue = Math.floor(monsterCard.xpValue * (1 + 0.5 * scalingFactor));
                    }
                    monsterCard.currentHp = monsterCard.maxHp;
                    monsterCard.id = `monster-${this.generateUniqueCardId()}`;
                    monsterCard.statusEffects = [];
                    room.gameState.board.monsters.push(monsterCard);
                    const spawnMessage = gameData.npcDialogue.dm.playMonster[Math.floor(Math.random() * gameData.npcDialogue.dm.playMonster.length)];
                    room.chatLog.push({ type: 'dm', text: `${spawnMessage} A ${monsterCard.name} appears!`, timestamp: Date.now() });
                }
            }
        } else if (room.gameState.board.monsters.length === 0) {
            room.chatLog.push({ type: 'dm', text: "An eerie silence fills the air... for now.", timestamp: Date.now() });
        }

        // Monsters take their actions
        room.gameState.board.monsters.forEach(monster => {
            const targetablePlayers = Object.values(room.players).filter(p => p.role === 'Explorer' && !p.isDowned);
            if (targetablePlayers.length > 0) {
                const target = targetablePlayers[Math.floor(Math.random() * targetablePlayers.length)];
                this.resolveAttack(room, monster, target, monster);
            }
        });
    }
    
    takeExplorerNpcTurn(room, npc) {
        const actionLoop = () => {
            const currentNpc = room.players[npc.id];
            if (!currentNpc || currentNpc.isDowned || currentNpc.currentAp <= 0) {
                return; // End action loop
            }
    
            const monsters = room.gameState.board.monsters.filter(m => m.currentHp > 0);
            const needsHealing = currentNpc.stats.currentHp < currentNpc.stats.maxHp / 2;
            const healingPotion = currentNpc.hand.find(c => c.name.includes("Healing Potion"));
            const weapon = currentNpc.equipment.weapon || { name: 'Unarmed Strike', type: 'Weapon', apCost: 1, effect: { dice: '1d4' } };
            
            let actionTaken = false;
    
            if (needsHealing && healingPotion && currentNpc.currentAp >= healingPotion.apCost) {
                this.resolveUseConsumable(room, currentNpc, healingPotion, currentNpc);
                actionTaken = true;
            } 
            else if (monsters.length > 0 && currentNpc.currentAp >= (weapon.apCost || 1)) {
                const target = monsters[Math.floor(Math.random() * monsters.length)];
                this.resolveAttack(room, currentNpc, target, weapon);
                actionTaken = true;
            }
            else if (currentNpc.currentAp >= gameData.actionCosts.guard) {
                this.resolveGuard(room, currentNpc);
                actionTaken = true;
            }
    
            if (actionTaken && room.players[npc.id]?.currentAp > 0) {
                setTimeout(actionLoop, 2000); 
            }
        };
        actionLoop();
    }
    
    // --- 3.7. Action Resolution ---
    resolvePlayerAction(socket, payload) {
        try {
            const room = this.findRoomBySocket(socket);
            const player = room?.players[socket.id];
            if (!room || !player) return;
            
            // Allow level up choices even if it's not the player's turn or game is paused
            if (payload.action === 'resolveLevelUpChoice') {
                 this.resolveLevelUpChoice(socket, { player, room, payload });
                 return;
            }

            if (player.pendingAction && payload.action !== 'resolveAttackRoll' && payload.action !== 'resolveDiceSequenceRoll') {
                return socket.emit('actionError', 'You must resolve your current action first.');
            }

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
                case 'resolveDiceSequenceRoll':
                    this.resolveDiceSequenceRoll(room, player);
                    break;
                case 'resolveStatusSaveRoll':
                    this.resolveStatusSaveRoll(room, player, payload);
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
            
            io.to(room.id).emit('promptAttackRoll', {
                rollerId: attacker.id,
                rollerName: attacker.name,
                title: `Attack Roll: ${attacker.name} vs ${target.name}`,
                description: `Using ${weaponCard.name}.`,
                dice: 'd20',
                bonus: attacker.stats.hitBonus,
                targetAC: target.requiredRollToHit,
                weaponId: weaponCard.id,
                targetId: target.id
            });
            return;
        } else {
             // Monster attack is handled instantly
            this._resolveNpcOrMonsterAttack(room, attacker, target, weaponCard);
        }
    }

    _resolveNpcOrMonsterAttack(room, attacker, target, weaponCard) {
        const isPlayerTarget = !!target.class;
    
        const attackBonus = attacker.attackBonus;
        const targetAC = isPlayerTarget ? (target.stats.shieldBonus + 10) : target.requiredRollToHit;
    
        io.to(room.id).emit('promptAttackRoll', {
            rollerId: 'npc-dm', // The DM is the one rolling for the monster
            rollerName: attacker.name,
            title: `Attack Roll: ${attacker.name} vs ${target.name}`,
            description: `Using ${weaponCard.name}.`,
            dice: 'd20',
            bonus: attackBonus,
            targetAC: targetAC,
        });
    
        setTimeout(() => {
            const roll = this.rollDice('1d20');
            const total = roll + attackBonus;
            const outcome = total >= targetAC ? "Hit" : "Miss";
    
            room.chatLog.push({ type: 'combat', rollerName: attacker.name, rollerId: 'npc-dm', text: `${attacker.name} attacks ${target.name} with ${weaponCard.name}... It's a ${outcome}! (Rolled ${roll} + ${attackBonus} vs AC ${targetAC})`, timestamp: Date.now() });
    
            const attackResolvedPayload = {
                rollerId: 'npc-dm',
                rollerName: attacker.name,
                roll, bonus: attackBonus, total, targetAC, outcome 
            };
            io.to(room.id).emit('attackResolved', attackResolvedPayload);
            
            if (outcome === "Hit") {
                setTimeout(() => {
                    const damageBonus = 0;
                    const damageRoll = this.rollDice(weaponCard.effect.dice);
                    const totalDamage = damageRoll + damageBonus;
    
                    let logText = `${attacker.name} deals ${totalDamage} damage to ${target.name}!`;
    
                    target.stats.currentHp -= totalDamage;
                    if (target.stats.currentHp <= 0) {
                        target.stats.currentHp = 0;
                        target.isDowned = true;
                        logText += ` ${target.name} is Downed!`;
                        this._modifyPartyHope(room, -2);
                    }
    
                    room.chatLog.push({ type: 'combat-hit', rollerName: attacker.name, text: logText, timestamp: Date.now() });
                    
                    const damageResolvedPayload = {
                        rollerId: 'npc-dm',
                        rollerName: attacker.name,
                        rolls: [damageRoll], // package as array for consistency
                        damageRoll, damageBonus, totalDamage, wasDefeated: target.isDowned
                    };
                    io.to(room.id).emit('damageResolved', damageResolvedPayload);
                    this.emitGameState(room.id);
                }, 1500);
            } else {
                this.emitGameState(room.id);
            }
        }, 1500); // Slower delay for DM rolls
    }

    _consumeAndApplyAttackBuffs(player, logParts) {
        const consumedBonuses = { hitBonus: 0, damageBonus: 0, extraDamageDice: '' };
        const effectsToRemove = [];
    
        player.statusEffects.forEach(effect => {
            if (effect.consumesOn === 'attack') {
                if(effect.bonuses) {
                    consumedBonuses.hitBonus += effect.bonuses.hitBonus || 0;
                    consumedBonuses.damageBonus += effect.bonuses.damageBonus || 0;
                }
                if(effect.extraDamageDice) {
                    if (consumedBonuses.extraDamageDice) {
                        consumedBonuses.extraDamageDice += `+${effect.extraDamageDice}`;
                    } else {
                        consumedBonuses.extraDamageDice = effect.extraDamageDice;
                    }
                }
                logParts.push(`empowered by ${effect.name}`);
                effectsToRemove.push(effect.name);
            }
        });
    
        if (effectsToRemove.length > 0) {
            player.statusEffects = player.statusEffects.filter(e => !effectsToRemove.includes(e.name));
        }
        
        return consumedBonuses;
    }

    resolveAttackRoll(room, player, weaponId, targetId) {
        try {
            const attacker = player;
            const target = room.gameState.board.monsters.find(m => m.id === targetId);
            const weapon = Object.values(attacker.equipment).find(c => c && c.id === weaponId) || (weaponId === 'unarmed' ? { id: 'unarmed', name: 'Unarmed Strike', effect: { dice: '1d4' } } : null);
            if (!attacker || !target || !weapon) return io.to(room.id).emit('diceRollError');
    
            const logParts = [];
            const consumedBonuses = this._consumeAndApplyAttackBuffs(attacker, logParts);
    
            const roll = this.rollDie('d20');
            const bonus = attacker.stats.hitBonus + consumedBonuses.hitBonus;
            const total = roll + bonus;
            const targetAC = target.requiredRollToHit;
            const outcome = total >= targetAC ? "Hit" : "Miss";
    
            let outcomeText = logParts.length > 0 ? `, ${logParts.join(', ')}` : '';
            room.chatLog.push({ type: 'combat', rollerName: attacker.name, rollerId: attacker.id, text: `${attacker.name} attacks ${target.name} with ${weapon.name}${outcomeText}... It's a ${outcome}! (Rolled ${roll} + ${bonus} vs AC ${targetAC})`, timestamp: Date.now() });
    
            io.to(room.id).emit('attackResolved', { rollerId: attacker.id, rollerName: attacker.name, roll, bonus, total, targetAC, outcome });
    
            if (outcome === 'Hit') {
                const combinedDice = [weapon.effect.dice, consumedBonuses.extraDamageDice].filter(Boolean).join('+');
                const parsed = this.parseDiceString(combinedDice);

                attacker.pendingAction = { 
                    actionType: 'damageRoll',
                    weaponId, 
                    targetId, 
                    rolls: [],
                    diceToRoll: parsed.dice,
                    staticBonus: parsed.bonus + attacker.stats.damageBonus + consumedBonuses.damageBonus,
                    totalDice: parsed.dice.length,
                    title: weapon.name,
                    sourceAttacker: { id: attacker.id, name: attacker.name, isPlayer: true }
                };

                setTimeout(() => {
                    const currentRoom = this.rooms[room.id];
                    const currentPlayer = currentRoom?.players[attacker.id];
                    if (currentRoom && currentPlayer && currentPlayer.pendingAction?.actionType === 'damageRoll') {
                        this._startOrContinueDiceSequence(currentRoom, currentPlayer);
                    }
                }, 1500);

            } else {
                attacker.stats = this.calculatePlayerStats(attacker, room.gameState.partyHope);
                this.emitGameState(room.id);
            }
        } catch(e) {
            console.error("Error in resolveAttackRoll", e);
            io.to(room.id).emit('diceRollError');
        }
    }

    resolveUseConsumable(room, player, card, target) {
        if (player.currentAp < (card.apCost || 1)) return;
    
        const effect = card.effect;
        const cardIndex = player.hand.findIndex(c => c.id === card.id);

        if (effect.dice && (effect.type === 'heal' || effect.type === 'damage')) {
            player.currentAp -= (card.apCost || 1);
            if (cardIndex !== -1) {
                const discardedCard = player.hand.splice(cardIndex, 1)[0];
                this._getDiscardPileForCard(room, discardedCard).push(discardedCard);
            }
            
            const parsed = this.parseDiceString(effect.dice);
            let staticBonus = parsed.bonus;
            if (effect.type === 'heal') staticBonus += player.stats.healingPower;

            player.pendingAction = {
                actionType: 'cardEffectRoll',
                card,
                targetId: target.id,
                rolls: [],
                diceToRoll: parsed.dice,
                staticBonus: staticBonus,
                totalDice: parsed.dice.length,
                title: card.name,
                sourceAttacker: { id: player.id, name: player.name, isPlayer: true }
            };

            this._startOrContinueDiceSequence(room, player);
            this.emitGameState(room.id);
            return;
        }
    
        player.currentAp -= (card.apCost || 1);
        if (cardIndex !== -1) {
            player.hand.splice(cardIndex, 1);
            this._getDiscardPileForCard(room, card).push(card);
        }
    
        let logText = `${player.name} uses ${card.name}`;
        if (target.id !== player.id) logText += ` on ${target.name}`;
        logText += '.';
    
        if (effect.type === 'buff') {
            this._applyStatusEffect(room, target, effect.status, effect.duration);
            logText += ` ${target.name} becomes ${effect.status}.`;
        }
        if (effect.type === 'utility' && effect.utilityType === 'add_shield_hp') {
            target.stats.shieldHp = (target.stats.shieldHp || 0) + effect.value;
            logText += ` ${target.name} gains ${effect.value} Shield HP.`;
        }
    
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
        if (target.class) {
            target.stats = this.calculatePlayerStats(target, room.gameState.partyHope);
        }
        this.emitGameState(room.id);
    }
    
    resolveCastSpell(room, player, card, target) {
        if (player.currentAp < (card.apCost || 1)) return;
    
        const effect = card.effect;
        if (effect.dice && (effect.type === 'heal' || effect.type === 'damage')) {
            player.currentAp -= (card.apCost || 1);
            const parsed = this.parseDiceString(effect.dice);
            let staticBonus = parsed.bonus;
            if (effect.type === 'heal') staticBonus += player.stats.healingPower;
            if (effect.type === 'damage') staticBonus += player.stats.spellPower;

            player.pendingAction = {
                actionType: 'cardEffectRoll',
                card,
                targetId: target?.id,
                rolls: [],
                diceToRoll: parsed.dice,
                staticBonus: staticBonus,
                totalDice: parsed.dice.length,
                title: card.name,
                sourceAttacker: { id: player.id, name: player.name, isPlayer: true }
            };
            this._startOrContinueDiceSequence(room, player);
            this.emitGameState(room.id);
            return;
        }
    
        player.currentAp -= (card.apCost || 1);
        let logText = `${player.name} casts ${card.name}`;
        if (target) logText += ` on ${target.name}`;
        logText += '.';
        
        room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
        this.emitGameState(room.id);
    }
    
    _startOrContinueDiceSequence(room, player) {
        const pa = player.pendingAction;
        if (!pa || !pa.diceToRoll) return;

        if (pa.diceToRoll.length > 0) {
            const dieToRoll = pa.diceToRoll[0];
            io.to(room.id).emit('promptDiceSequenceRoll', {
                rollerId: player.id,
                rollerName: player.name,
                title: pa.title || 'Rolling',
                description: `Rolling for ${pa.actionType === 'damageRoll' ? 'damage' : 'effect'}.`,
                dice: dieToRoll,
                sequenceInfo: {
                    current: pa.rolls.length + 1,
                    total: pa.totalDice
                }
            });
        } else {
            this._resolveDiceSequence(room, player);
        }
    }

    resolveDiceSequenceRoll(room, player) {
        const pa = player.pendingAction;
        if (!pa || pa.diceToRoll.length === 0) return io.to(room.id).emit('diceRollError');

        const dieType = pa.diceToRoll.shift(); // Remove the die from the queue
        const rollValue = this.rollDie(dieType);
        pa.rolls.push(rollValue);

        io.to(room.id).emit('diceSequenceRollResult', {
            rollerId: player.id,
            rollerName: player.name,
            rollValue,
            sequenceInfo: {
                current: pa.rolls.length,
                total: pa.totalDice
            }
        });
        
        // Use a short delay before continuing to allow players to see the result
        setTimeout(() => this._startOrContinueDiceSequence(room, player), 1500);
    }

    _resolveDiceSequence(room, player) {
        const pa = player.pendingAction;
        if (!pa) return;
    
        const totalRollValue = pa.rolls.reduce((sum, r) => sum + r, 0);
        const totalValue = totalRollValue + pa.staticBonus;
        let wasDefeated = false;
        
        const sourceAttacker = pa.sourceAttacker || player;
    
        if (pa.actionType === 'damageRoll') {
            const target = room.gameState.board.monsters.find(m => m.id === pa.targetId);
            if (!target) {
                // Target might have been defeated by another action. Abort gracefully.
                player.pendingAction = null;
                io.to(player.id).emit('actionError', `Target ${pa.targetId} no longer valid.`);
                io.to(player.id).emit('diceRollError');
                this.emitGameState(room.id);
                return;
            }
            
            target.currentHp -= totalValue;
            wasDefeated = target.currentHp <= 0;
            let logText = `${sourceAttacker.name} deals ${totalValue} damage to ${target.name}!`;
    
            if (wasDefeated) {
                logText += ` ${target.name} has been defeated!`;
                this._grantXpForKill(room, sourceAttacker, target);
                room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.id !== target.id);
                this.checkForLootDrop(room, target);
            }
            room.chatLog.push({ type: 'combat-hit', rollerName: sourceAttacker.name, rollerId: sourceAttacker.id, text: logText, timestamp: Date.now() });
            io.to(room.id).emit('damageResolved', { rollerId: player.id, rollerName: sourceAttacker.name, rolls: pa.rolls, damageRoll: totalRollValue, damageBonus: pa.staticBonus, totalDamage: totalValue, wasDefeated });
        
        } else if (pa.actionType === 'cardEffectRoll' || pa.actionType === 'abilityEffectRoll') {
            const effectSource = pa.card || pa.ability;
            const effect = effectSource.effect;
            const effectType = effect.type;
    
            // NEW: Handle AOE target separately
            if (effect.target === 'aoe') {
                const monsters = room.gameState.board.monsters;
                let targetsHit = 0;
                let defeatedMonsters = [];
    
                monsters.forEach(monster => {
                    monster.currentHp -= totalValue;
                    targetsHit++;
                    if (monster.currentHp <= 0) {
                        defeatedMonsters.push(monster.name);
                        this._grantXpForKill(room, sourceAttacker, monster);
                        this.checkForLootDrop(room, monster);
                    }
                });
                
                room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.currentHp > 0);
                
                let logText = `${sourceAttacker.name}'s ${effectSource.name} hits ${targetsHit} target(s) for ${totalValue} damage each!`;
                if (defeatedMonsters.length > 0) {
                    logText += ` ${defeatedMonsters.join(', ')} defeated!`;
                }
                room.chatLog.push({ type: 'action-good', rollerName: sourceAttacker.name, rollerId: sourceAttacker.id, text: logText, timestamp: Date.now() });
                io.to(room.id).emit('cardEffectRollResolved', { rollerId: player.id, rollerName: sourceAttacker.name, rolls: pa.rolls, rollValue: totalRollValue, bonus: pa.staticBonus, totalValue: totalValue, effectType, cardName: effectSource.name, targetName: 'Multiple Targets', wasDefeated: defeatedMonsters.length > 0 });
            } else {
                // Handle single-target logic
                const target = room.players[pa.targetId] || room.gameState.board.monsters.find(m => m.id === pa.targetId);
                
                if (!target) {
                    const errorMessage = `${effectSource.name} fizzles! Target is no longer valid.`;
                    room.chatLog.push({ type: 'system-bad', rollerName: sourceAttacker.name, rollerId: sourceAttacker.id, text: errorMessage, timestamp: Date.now() });
                    io.to(player.id).emit('actionError', errorMessage);
                    io.to(player.id).emit('diceRollError');
                    player.pendingAction = null;
                    this.emitGameState(room.id);
                    return;
                }
    
                let logText = '';
                if (effectType === 'heal') {
                    target.stats.currentHp = Math.min(target.stats.maxHp, target.stats.currentHp + totalValue);
                    logText = `${sourceAttacker.name} uses ${effectSource.name} to heal ${target.name} for ${totalValue} HP!`;
                } else if (effectType === 'damage') {
                    if (target.class) target.stats.currentHp -= totalValue;
                    else target.currentHp -= totalValue;
                    wasDefeated = (target.class ? target.stats.currentHp : target.currentHp) <= 0;
                    logText = `${sourceAttacker.name}'s ${effectSource.name} deals ${totalValue} damage to ${target.name}!`;
                    
                    if (wasDefeated) {
                        logText += ` ${target.name} has been defeated!`;
                        if(!target.class) {
                            this._grantXpForKill(room, sourceAttacker, target);
                            room.gameState.board.monsters = room.gameState.board.monsters.filter(m => m.id !== target.id);
                            this.checkForLootDrop(room, target);
                        } else {
                            target.stats.currentHp = 0;
                            target.isDowned = true;
                        }
                    } else if (effect.chanceToApplyStatus && Math.random() < effect.chanceToApplyStatus.chance) {
                        this._applyStatusEffect(room, target, effect.chanceToApplyStatus.status, 2);
                        logText += ` ${target.name} is now ${effect.chanceToApplyStatus.status}!`;
                    }
                }
                room.chatLog.push({ type: 'action-good', rollerName: sourceAttacker.name, rollerId: sourceAttacker.id, text: logText, timestamp: Date.now() });
                io.to(room.id).emit('cardEffectRollResolved', { rollerId: player.id, rollerName: sourceAttacker.name, rolls: pa.rolls, rollValue: totalRollValue, bonus: pa.staticBonus, totalValue, effectType, cardName: effectSource.name, targetName: target.name, wasDefeated });
            }
        }
        
        player.pendingAction = null;
        if (!Object.values(room.players).some(p => p.pendingAction?.actionType === 'levelUp')) {
            Object.values(room.players).forEach(p => {
                p.stats = this.calculatePlayerStats(p, room.gameState.partyHope);
            });
            this.emitGameState(room.id);
        }
    }
    
    _applyStatusEffect(room, target, statusName, duration) {
        const statusDef = gameData.statusEffectDefinitions[statusName];
        if (!statusDef) return;

        const existingEffect = target.statusEffects?.find(e => e.name === statusName);
        if (existingEffect) {
            existingEffect.duration = Math.max(existingEffect.duration, duration);
        } else {
             if (!target.statusEffects) target.statusEffects = [];
            target.statusEffects.push({
                name: statusName,
                duration: duration,
                ...statusDef
            });
        }
        
        if (target.class) {
            target.stats = this.calculatePlayerStats(target, room.gameState.partyHope);
        }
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
        if (player.currentAp < ability.apCost) return;
        
        if (player.usedAbilityThisTurn && ability.apCost === 0) {
             const playerSocket = io.sockets.sockets.get(player.id);
             if (playerSocket) playerSocket.emit('actionError', 'You can only use that ability once per turn.');
            return;
        }

        player.currentAp -= ability.apCost;
        if (ability.apCost === 0) {
            player.usedAbilityThisTurn = true;
        }

        const effect = ability.effect;
        if (!effect) {
             this.emitGameState(room.id);
             return;
        }

        let logText = `${player.name} uses ${ability.name}!`;

        switch (effect.type) {
            case 'buff': // For Barbarian, Ranger, Rogue, Warrior
                this._applyStatusEffect(room, player, effect.status, effect.duration);
                logText += ` ${gameData.statusEffectDefinitions[effect.status]?.description || ''}`;
                room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
                player.stats = this.calculatePlayerStats(player, room.gameState.partyHope);
                this.emitGameState(room.id);
                break;

            case 'heal': // For Cleric
                const parsed = this.parseDiceString(effect.dice);
                const statBonus = effect.statBonus ? (player.stats[effect.statBonus] || 0) : 0;
                const staticBonus = parsed.bonus + statBonus + player.stats.healingPower;

                player.pendingAction = {
                    actionType: 'abilityEffectRoll',
                    ability: ability,
                    effect: effect,
                    targetId: player.id, // self-target
                    rolls: [],
                    diceToRoll: parsed.dice,
                    staticBonus: staticBonus,
                    totalDice: parsed.dice.length,
                    title: ability.name,
                    sourceAttacker: { id: player.id, name: player.name, isPlayer: true }
                };

                room.chatLog.push({ type: 'action', playerName: player.name, text: logText, timestamp: Date.now() });
                this._startOrContinueDiceSequence(room, player);
                this.emitGameState(room.id);
                break;
                
            case 'resource': // For Mage
                if (effect.resource === 'ap') {
                    player.currentAp = Math.min(player.stats.maxAP, player.currentAp + effect.amount);
                    logText += ` They recover ${effect.amount} AP.`;
                }
                room.chatLog.push({ type: 'action-good', playerName: player.name, text: logText, timestamp: Date.now() });
                this.emitGameState(room.id);
                break;
        }
    }
    
    // --- 3.8. Loot & Item Generation ---
    _grantXpForKill(room, killer, monster) {
        if (!monster.xpValue || !killer || !killer.class) return;

        room.gameState.enemiesDefeatedThisRun = (room.gameState.enemiesDefeatedThisRun || 0) + 1;
        killer.enemiesDefeated = (killer.enemiesDefeated || 0) + 1;

        const explorers = Object.values(room.players).filter(p => p.role === 'Explorer' && !p.isDowned);
        if (explorers.length === 0) return;

        const xpPerPlayer = Math.floor(monster.xpValue / explorers.length);
        room.chatLog.push({ type: 'system-good', text: `The party gains ${monster.xpValue} XP for defeating the ${monster.name}!`, timestamp: Date.now() });
        
        explorers.forEach(p => this._addXpToPlayer(room, p, xpPerPlayer));

        if (!explorers.some(p => p.pendingAction?.actionType === 'levelUp')) {
            this.emitGameState(room.id);
        }
    }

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
    resolveLevelUpChoice(socket, { player, room, payload }) {
        if (!player.pendingAction || player.pendingAction.actionType !== 'levelUp') return;

        // Apply level up benefits
        player.level++;
        player.xp -= player.xpToNextLevel;
        player.xpToNextLevel = Math.floor(player.xpToNextLevel * 1.5);
        player.inRunStatBonuses[payload.stat]++;
        
        player.stats = this.calculatePlayerStats(player, room.gameState.partyHope);
        player.stats.currentHp = player.stats.maxHp; // Full heal

        room.chatLog.push({ type: 'system-good', playerName: player.name, text: `${player.name} reached Level ${player.level} and increased their ${payload.stat.toUpperCase()}!`, timestamp: Date.now() });
        player.pendingAction = null; // Clear this player's action first

        // Check for chained level up for THIS player
        if (player.xp >= player.xpToNextLevel) {
            this._addXpToPlayer(room, player, 0); // Re-trigger the prompt for the same player.
            this.emitGameState(room.id); // Update UI
            return;
        }

        // Now, check if anyone else is still pending a level up.
        const anotherPlayerIsLeveling = Object.values(room.players).some(p => p.pendingAction?.actionType === 'levelUp');

        if (!anotherPlayerIsLeveling) {
            room.gameState.isPaused = false;
            room.gameState.pauseReason = '';
            // The game loop was paused. We need to kickstart it again.
            this.moveToNextTurn(room);
        } else {
            // Someone else is still leveling up. The game remains paused. Just update the UI.
            this.emitGameState(room.id);
        }
    }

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

        // Check for items that grant advantage
        const advantageItem = player.hand.find(c => c.effect?.grantsAdvantage && c.relevantSkill === source.skill);
        const hasAdvantage = !!advantageItem;


        io.to(room.id).emit('promptSkillCheckRoll', {
            rollerId: player.id,
            rollerName: player.name,
            title: `Skill Check: ${source.description}`,
            description: `Rolling a ${source.skill.toUpperCase()} check against a DC of ${source.dc}.`,
            dice: 'd20',
            bonus: player.stats[source.skill] || 0,
            targetAC: source.dc,
            hasAdvantage: hasAdvantage,
            relevantItemName: advantageItem ? advantageItem.name : null
        });
    }

    resolveSkillCheckRoll(room, player, payload) {
        try {
            const { source, type } = this._getSkillCheckContext(room, player, payload.interactionData);
            if (!source) return io.to(room.id).emit('diceRollError');
    
            const roll1 = this.rollDie('d20');
            const roll2 = payload.hasAdvantage ? this.rollDie('d20') : roll1;
            const roll = Math.max(roll1, roll2);

            const bonus = player.stats[source.skill] || 0;
            const total = roll + bonus;
            const outcome = total >= source.dc ? "Success" : "Failure";
    
            let resultText = `${player.name} attempts the check... It's a ${outcome}! (Rolled ${roll} + ${bonus} vs DC ${source.dc})`;
            if(payload.hasAdvantage) resultText += ` with advantage (rolls: ${roll1}, ${roll2})`;
            room.chatLog.push({ type: outcome === 'Success' ? 'action-good' : 'system-bad', rollerName: player.name, text: resultText, timestamp: Date.now() });
            io.to(room.id).emit('skillCheckResolved', { roll, bonus, total, targetAC: source.dc, outcome });
    
            if (outcome === 'Success') {
                this._addXpToPlayer(room, player, 10);
            }

            const resultAction = outcome === 'Success' ? source.success : source.failure;
    
            if (resultAction) {
                switch (resultAction.type) {
                    case 'aoe_damage':
                        room.gameState.board.monsters.forEach(m => {
                            const damage = this.rollDice(resultAction.value);
                            m.currentHp -= damage;
                            if (m.currentHp <= 0) this._grantXpForKill(room, player, m);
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
    
            if (!player.pendingAction) this.emitGameState(room.id);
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
        const advantageItem = player.hand.find(c => c.effect?.grantsAdvantage && c.relevantSkill === firstStage.skill);
        const hasAdvantage = !!advantageItem;


        io.to(room.id).emit('promptSkillCheckRoll', {
            rollerId: player.id,
            rollerName: player.name,
            title: `Skill Check: ${interactionName}`,
            description: firstStage.description || `Rolling a ${firstStage.skill.toUpperCase()} check.`,
            dice: 'd20',
            bonus: player.stats[firstStage.skill] || 0,
            targetAC: firstStage.dc,
            hasAdvantage: hasAdvantage,
            relevantItemName: advantageItem ? advantageItem.name : null,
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
        const player = room?.players[socket.id];
        if (room && player && !player.pendingAction) {
            gameManager.beginEndOfTurnPhase(room, player);
        }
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
