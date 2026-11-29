import { contextBridge, ipcRenderer } from "electron";
import {
  TALARIA_IPC_CHANNELS,
  type TalariaBridge,
  type TalariaConnectionConfig,
} from "../shared/bridge.js";

const bridge: TalariaBridge = {
  getConnectionConfig(): Promise<TalariaConnectionConfig> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_CONNECTION_CONFIG) as Promise<
      TalariaConnectionConfig
    >;
  },
  setKeepDaemonOnClose(keep: boolean): Promise<void> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.SET_KEEP_DAEMON_ON_CLOSE, keep) as Promise<void>;
  },
  getKeepDaemonOnClose(): Promise<boolean> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_KEEP_DAEMON_ON_CLOSE) as Promise<boolean>;
  },
};

contextBridge.exposeInMainWorld("talariaBridge", bridge);
