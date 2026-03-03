import dotenv from "dotenv";
dotenv.config();
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import { WORD_SETS } from './data/wordSets.js';

const app = express();
app.use(cors());

const PORT = process.env.PORT || 3001;

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.FRONTEND_URL,
    methods: ["GET", "POST"]
  }
});

const ROUND_TIME = 60;
const MAX_ROUNDS = 5;

// Store room state
const rooms = {};

// Mask letters
const generateInitialHint = (word) => {
  let hintArr = word.replace(/[a-zA-Z0-9]/g, "_").split("");

  // Decide how many to reveal based on length
  let revealCount = Math.max(0, Math.floor(word.length / 3));
  if (word.length <= 2) revealCount = 0;

  let hiddenIndices = [];
  for (let i = 0; i < word.length; i++) {
    if (word[i] !== " " && word[i] !== "-") hiddenIndices.push(i);
  }

  for (let i = 0; i < revealCount && hiddenIndices.length > 0; i++) {
    const r = Math.floor(Math.random() * hiddenIndices.length);
    const idx = hiddenIndices[r];
    hintArr[idx] = word[idx];
    hiddenIndices.splice(r, 1);
  }

  return hintArr.join("");
};

// Broadcast personalized game state
const broadcastUpdateGame = (roomName) => {
  if (!rooms[roomName]) return;
  const room = rooms[roomName];
  room.players.forEach(p => {
    // Drawer sees full word if round is active
    const displayWord = (p.isDrawing && room.isRoundActive)
      ? room.currentWord
      : (room.wordHint || "WAITING...");

    io.to(p.id).emit("update_game", {
      players: room.players,
      wordHint: displayWord,
      timeLeft: room.timeLeft,
      isRoundActive: room.isRoundActive,
      currentRound: room.currentRound,
      hasStarted: room.hasStarted
    });
  });
};

// Helper to pass turn
const passTurn = (room) => {
  if (!rooms[room]) return;
  const currentRoom = rooms[room];
  if (currentRoom.players.length === 0) return;

  // Find next drawer
  const currentDrawerIndex = currentRoom.players.findIndex(p => p.isDrawing);
  if (currentDrawerIndex !== -1) {
    currentRoom.players[currentDrawerIndex].isDrawing = false;
  }

  const nextDrawerIndex = currentDrawerIndex === -1 ? 0 : (currentDrawerIndex + 1) % currentRoom.players.length;
  currentRoom.players[nextDrawerIndex].isDrawing = true;

  // If we wrapped back around to index 0, that means a full round of players has passed
  if (nextDrawerIndex === 0 && currentDrawerIndex !== -1) {
    currentRoom.currentRound += 1;
  }

  // Check for Game Over before proceeding
  if (currentRoom.currentRound > MAX_ROUNDS) {
    // Determine winner
    const sortedPlayers = [...currentRoom.players].sort((a, b) => b.points - a.points);
    const winner = sortedPlayers[0];

    io.to(room).emit("game_over", {
      winner: winner,
      players: sortedPlayers
    });

    // Clear the room out
    if (currentRoom.timerInterval) clearInterval(currentRoom.timerInterval);
    delete rooms[room];
    return;
  }

  // Reset round state
  currentRoom.currentWord = "";
  currentRoom.wordHint = "";
  currentRoom.drawingHistory = [];
  currentRoom.timeLeft = ROUND_TIME;
  currentRoom.isRoundActive = false;
  currentRoom.players.forEach(p => p.correct = false);

  if (currentRoom.timerInterval) {
    clearInterval(currentRoom.timerInterval);
    currentRoom.timerInterval = null;
  }

  broadcastUpdateGame(room);
  io.to(room).emit("clear_canvas");

  // Auto-request words for the new drawer to keep game moving
  const newDrawerSocketId = currentRoom.players[nextDrawerIndex].id;
  const randomSet = WORD_SETS[Math.floor(Math.random() * WORD_SETS.length)];
  io.to(newDrawerSocketId).emit("receive_word_choices", randomSet);
};

// Helper: End current round (time up or everyone guessed)
const endRound = (room, reason) => {
  if (!rooms[room]) return;
  const currentRoom = rooms[room];
  if (currentRoom.timerInterval) {
    clearInterval(currentRoom.timerInterval);
    currentRoom.timerInterval = null;
  }

  io.to(room).emit("receive_message", {
    name: "System",
    message: `Turn ended! The word was: ${currentRoom.currentWord}. Reason: ${reason}`,
    isSystem: true
  });

  // Short pause before next turn
  setTimeout(() => passTurn(room), 3000);
};

const checkAllGuessed = (room) => {
  const currentRoom = rooms[room];
  if (!currentRoom) return false;
  // Everyone EXCEPT drawer
  const guessers = currentRoom.players.filter(p => !p.isDrawing);
  if (guessers.length === 0) return false;
  return guessers.every(p => p.correct);
};

io.on("connection", (socket) => {
  console.log(`User Connected: ${socket.id}`);

  socket.on("join_room", ({ name, room }) => {
    socket.join(room);

    if (!rooms[room]) {
      rooms[room] = {
        players: [],
        currentWord: "",
        wordHint: "",
        drawingHistory: [],
        timeLeft: ROUND_TIME,
        timerInterval: null,
        isRoundActive: false,
        currentRound: 1,
        hasStarted: false
      };
    }

    const currentRoom = rooms[room];
    const playerIndex = currentRoom.players.findIndex(p => p.id === socket.id);

    if (playerIndex === -1) {
      currentRoom.players.push({
        id: socket.id,
        name: name || "Guest",
        points: 0,
        isDrawing: currentRoom.players.length === 0,
        correct: false
      });
    }

    // Send updated game state with personalized wordHint
    broadcastUpdateGame(room);

    // Send drawing history to the new player
    if (currentRoom.drawingHistory.length > 0) {
      socket.emit("load_history", currentRoom.drawingHistory);
    }
  });

  socket.on("start_game", (room) => {
    if (rooms[room] && rooms[room].players.length >= 2 && !rooms[room].hasStarted) {
      rooms[room].hasStarted = true;
      rooms[room].currentRound = 1;

      broadcastUpdateGame(room);

      // Give choices to the first drawer to kick it off
      const drawer = rooms[room].players.find(p => p.isDrawing);
      if (drawer) {
        const randomSet = WORD_SETS[Math.floor(Math.random() * WORD_SETS.length)];
        io.to(drawer.id).emit("receive_word_choices", randomSet);
      }
    }
  });

  socket.on("request_word_choices", (room) => {
    // Make sure we only give choices if round isn't active
    if (!rooms[room] || rooms[room].isRoundActive) return;
    const randomSet = WORD_SETS[Math.floor(Math.random() * WORD_SETS.length)];
    socket.emit("receive_word_choices", randomSet);
  });

  socket.on("select_word", ({ room, word }) => {
    if (rooms[room] && !rooms[room].isRoundActive) {
      const currentRoom = rooms[room];
      currentRoom.currentWord = word;
      const hint = generateInitialHint(word);
      currentRoom.wordHint = hint;
      currentRoom.isRoundActive = true;
      currentRoom.timeLeft = ROUND_TIME;

      currentRoom.players.forEach(p => p.correct = false);

      // Send personalized round_started to each player
      currentRoom.players.forEach(p => {
        io.to(p.id).emit("round_started", {
          wordHint: p.isDrawing ? currentRoom.currentWord : hint,
          players: currentRoom.players,
          timeLeft: currentRoom.timeLeft,
          currentRound: currentRoom.currentRound
        });
      });

      // Start timer
      if (currentRoom.timerInterval) clearInterval(currentRoom.timerInterval);
      currentRoom.timerInterval = setInterval(() => {
        currentRoom.timeLeft -= 1;

        // Half-time reveal
        if (currentRoom.timeLeft === Math.floor(ROUND_TIME / 2) && currentRoom.currentWord) {
          const actualWord = currentRoom.currentWord;
          let hintArr = currentRoom.wordHint.split("");
          let revealCount = Math.max(1, Math.floor(actualWord.length / 4));
          if (actualWord.length <= 3) revealCount = 1;

          let hiddenIndices = [];
          for (let i = 0; i < actualWord.length; i++) {
            if (hintArr[i] === "_" && actualWord[i] !== " " && actualWord[i] !== "-") {
              hiddenIndices.push(i);
            }
          }

          for (let i = 0; i < revealCount && hiddenIndices.length > 0; i++) {
            const r = Math.floor(Math.random() * hiddenIndices.length);
            const idx = hiddenIndices[r];
            hintArr[idx] = actualWord[idx];
            hiddenIndices.splice(r, 1);
          }
          currentRoom.wordHint = hintArr.join("");

          broadcastUpdateGame(room);
        }

        io.to(room).emit("timer_update", currentRoom.timeLeft);

        if (currentRoom.timeLeft <= 0) {
          endRound(room, "Time's up!");
        }
      }, 1000);
    }
  });

  socket.on("send_message", (data) => {
    // The client now passes roomId
    const userRoom = data.roomId;
    if (!userRoom || !rooms[userRoom]) return;

    const room = rooms[userRoom];
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    if (!room.isRoundActive) {
      io.to(userRoom).emit("receive_message", {
        name: player.name,
        message: data.message,
        isSystem: false
      });
      return;
    }

    const isCorrect = data.message.toLowerCase().trim() === room.currentWord.toLowerCase().trim();

    // Guessing logic
    if (isCorrect && !player.isDrawing && !player.correct) {
      const pointsAwarded = Math.max(10, room.timeLeft * 2); // Score based on time remaining 
      player.points += pointsAwarded;
      player.correct = true;

      // Also award drawer points
      const drawer = room.players.find(p => p.isDrawing);
      if (drawer) drawer.points += 10;

      broadcastUpdateGame(userRoom);

      io.to(userRoom).emit("receive_message", {
        name: "System",
        message: `${player.name} guessed it! (+${pointsAwarded} pts)`,
        isSystem: true,
        success: true
      });

      if (checkAllGuessed(userRoom)) {
        endRound(userRoom, "Everyone guessed the word!");
      }

    } else if (!isCorrect) {
      io.to(userRoom).emit("receive_message", {
        name: player.name,
        message: data.message,
        isSystem: false
      });
    }
  });

  socket.on("send_drawing", (data) => {
    if (!rooms[data.roomId]) return;
    rooms[data.roomId].drawingHistory.push(data.path);
    socket.to(data.roomId).emit("receive_drawing", { path: data.path });
  });

  socket.on("clear_canvas", (roomId) => {
    if (!rooms[roomId]) return;
    rooms[roomId].drawingHistory = [];
    io.to(roomId).emit("clear_canvas");
  });

  socket.on("disconnecting", () => {
    socket.rooms.forEach(room => {
      if (rooms[room]) {
        const wasDrawer = rooms[room].players.find(p => p.id === socket.id)?.isDrawing;
        rooms[room].players = rooms[room].players.filter(p => p.id !== socket.id);

        if (rooms[room].players.length === 0) {
          if (rooms[room].timerInterval) clearInterval(rooms[room].timerInterval);
          delete rooms[room];
        } else {
          if (wasDrawer) {
            io.to(room).emit("receive_message", {
              name: "System",
              message: "The drawer left the game. Next turn.",
              isSystem: true
            });
            endRound(room, "Drawer disconnected.");
          } else {
            broadcastUpdateGame(room);
            // Check if everyone left guessed it now
            if (rooms[room].isRoundActive && checkAllGuessed(room)) {
              endRound(room, "Everyone guessed the word!");
            }
          }
        }
      }
    });
  });
});

server.listen(PORT, () => console.log(`Server running on ${PORT}`));


