import { ResearchDb } from "../db.js";
import type { PaperExecutionRecord, PaperExecutionStorage } from "./types.js";

export class SqlitePaperExecutionStorage implements PaperExecutionStorage {
  constructor(private readonly db: ResearchDb) {}

  async recordExecution(record: PaperExecutionRecord): Promise<void> {
    this.db.insertPaperExecution(record);
  }
}
