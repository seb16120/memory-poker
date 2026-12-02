# Memory Poker

A two-player memory duel for Brainy Games Hub. Choose a 3 × 3 grid (9 cards) or a 4 × 4 grid (16 cards). Pick two hidden cards to build your best poker hand with three community cards. For equal hands, the faster player wins the round.

- **Local** — Play in turns on one screen.
- **Online (V1.1.1)** — Enter a nickname, invite a second player by room code, link or QR code, then play simultaneously on two screens. The operating system's share menu is available in browsers that support it. Both players can see the room settings before they confirm they are ready.

Memorization lasts 60, 45, 30 or 20 seconds. Placement offers those same limits and an unlimited option. A complete hand is confirmed automatically at the deadline. If both hands are incomplete, replay the round. In an unlimited online match, a detected disconnect gives the player 60 seconds to return before the connected opponent wins.

The online page at `online/` uses anonymous Supabase sessions, the shared Brainy Games Hub project and the `memory_poker_online` RPC. The server decides phase transitions and scores. The RPC keeps unrevealed choices private. Online clients refresh the room periodically.

At the end of a match, both players see the final scores, wins on time and optimal hands found. If both accept a rematch, the same room and settings are reused with a new deal and fresh scores.

A brief connection interruption keeps the server timer running. On reconnection, the game restores the server's saved chips and confirmation status. Match results identify the player who forfeited. If someone leaves during a rematch invitation, the other player keeps their match summary.

[Play Memory Poker](https://seb16120.github.io/memory-poker/)
