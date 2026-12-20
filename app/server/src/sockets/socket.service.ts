import { Injectable } from '@nestjs/common';
import { Server } from 'socket.io';

@Injectable()
export class SocketService {
  private server: Server;

  setServer(server: Server) {
    this.server = server;
  }

  emitToUser<T>(userId: string, event: string, payload: T) {
    this.server.to(`user:${userId}`).emit(event, payload);
  }

  emitSessionInvitations(
    players: [
      { id: string; inviteStatus: string; timeMs: number; points: number },
    ],
    payload: {
      sessionId: string;
      hostId: string;
    },
  ) {
    for (const player of players) {
      this.emitToUser(player.id, 'session:invited', payload);
    }
  }
}
