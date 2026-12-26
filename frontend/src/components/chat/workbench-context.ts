import { createContext, useContext, type ReactNode } from "react";

export type Panel = "tasks" | "agents" | "changes" | "context" | "detail";
export const WorkbenchContext = createContext<{
  showDetail: (title: string, content: ReactNode) => void;
}>({ showDetail: () => {} });
export const useWorkbench = () => useContext(WorkbenchContext);
