const { Server } = require('socket.io');
const { CLIENT_URL } = require('./env.config');
const socketAuthMiddleware = require('../middlewares/socketAuth.middleware');

let io = null;

/**
 * Configure and initialize Socket.IO server
 */
const initSocketServer = (httpServer) => {
  const allowedOrigins = [
    CLIENT_URL,
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ].filter(Boolean);

  io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (
          allowedOrigins.includes(origin) ||
          origin.startsWith('http://localhost:') ||
          origin.startsWith('http://127.0.0.1:') ||
          CLIENT_URL === '*'
        ) {
          return callback(null, true);
        }
        return callback(null, true);
      },
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  // Keep anonymous connections working for existing public socket features,
  // but authenticate clients that provide a token so private user-room events
  // (including AI Stylist completion) can be routed safely.
  io.use((socket, next) => {
    const hasToken = Boolean(
      socket.handshake.auth?.token
      || socket.handshake.headers?.authorization
      || socket.handshake.query?.token
    );
    if (!hasToken) return next();
    return socketAuthMiddleware(socket, next);
  });
  io.on('connection', (socket) => {
    if (socket.user?.id) socket.join(String(socket.user.id));
  });

  return io;
};

const getIO = () => {
  if (!io) {
    throw new Error('Socket.IO has not been initialized. Call initSocketServer first.');
  }
  return io;
};

module.exports = {
  initSocketServer,
  getIO,
};
