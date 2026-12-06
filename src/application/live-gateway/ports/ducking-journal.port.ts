export interface DuckingVolumeRecord {
  user: number;
  applied: number;
  previousApplied?: number;
  phase: "duck" | "restore" | "conflict";
  writtenAt: number;
}

export interface DuckingJournal {
  load(): Promise<ReadonlyMap<string, DuckingVolumeRecord>>;
  save(playerId: string, record: DuckingVolumeRecord | undefined): Promise<void>;
}
