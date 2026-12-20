export type GameSession = {
  id: string;
  config: Config;
  status: 'NotStarted' | 'InProgress' | 'Completed';
};

export type Config = {
  id: string;
  usersIds: string[];
  rules: Rule[];
  optins:
};

export type Player = {
  id: string;
  inviteStaus: 'PENDING' | 'ACCEPTED' | 'BLOCKED';
  timeMs: number;
};

export type Rule = {
  id: string;
  chipById: string;
  chipGuessId: string;
  chipFilterIds: string[];
  difficulty: number;
  questionsCount: number;
};
