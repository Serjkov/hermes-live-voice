import { isTaskOperationallyClosed, type TaskRecord } from "../../domain/tasks/index.js";
import type { TaskSupervisorPort } from "./ports/task-supervisor.port.js";
import type { DirectMusicResult } from "./ports/direct-music.port.js";

/** A handoff outlives the voice connection, but not the exact background task. */
export function watchMusicHandoff(
  supervisor: Pick<TaskSupervisorPort, "get" | "subscribe">,
  ownerId: string,
  taskId: string,
  release: NonNullable<DirectMusicResult["releaseFallback"]>,
  onReadFailure: () => void,
): void {
  let isSettled = false;
  const settle = (task?: TaskRecord) => {
    if (isSettled || (task && (task.taskId !== taskId || !isTaskOperationallyClosed(task)))) return;
    isSettled = true;
    unsubscribe();
    release(task?.status === "completed" ? undefined : "unconfirmed");
  };
  const unsubscribe = supervisor.subscribe(ownerId, settle);
  // The run can finish before the submission receipt is handled.
  void supervisor.get(ownerId, taskId).then(settle).catch(onReadFailure);
}
