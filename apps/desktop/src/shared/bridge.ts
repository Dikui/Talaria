export interface TalariaConnectionConfig {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly humanToken: string;
  readonly keepDaemonOnClose?: boolean;
}

export interface TalariaBridge {
  getConnectionConfig(): Promise<TalariaConnectionConfig>;
  setKeepDaemonOnClose(keep: boolean): Promise<void>;
  getKeepDaemonOnClose?: () => Promise<boolean>;
}

export const TALARIA_IPC_CHANNELS = {
  GET_CONNECTION_CONFIG: "talaria:getConnectionConfig",
  SET_KEEP_DAEMON_ON_CLOSE: "talaria:setKeepDaemonOnClose",
  GET_KEEP_DAEMON_ON_CLOSE: "talaria:getKeepDaemonOnClose",
} as const;
