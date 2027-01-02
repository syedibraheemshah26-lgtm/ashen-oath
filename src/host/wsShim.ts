// Browser stand-in for the 'ws' package when the game simulation is bundled into the phone
// host worker. server/game.mjs only reads `WebSocket.OPEN` from it; the socket objects themselves
// are supplied by hostWorker.ts.
export const WebSocket = { OPEN: 1, CLOSING: 2, CLOSED: 3, CONNECTING: 0 } as const;
export default { WebSocket };
