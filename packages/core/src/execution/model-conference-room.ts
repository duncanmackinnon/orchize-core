import { createHash, randomUUID } from "node:crypto";

export interface ConferenceParticipant {
  id: string;
  role: string;
  displayName: string;
  provider: string;
  model: string;
  perspective: string;
  costToDateUsd: number;
}

export type WhiteboardItemKind =
  | "perspective"
  | "claim"
  | "proposed_diff"
  | "question"
  | "consensus"
  | "disagreement";

export interface WhiteboardItem {
  id: string;
  authorId: string;
  authorName: string;
  topic: string;
  kind: WhiteboardItemKind;
  content: string;
  evidenceReferences?: string[];
  createdAt: string;
}

export type ConferenceStatus =
  | "convened"
  | "in_debate"
  | "consensus_reached"
  | "user_intervened"
  | "adjourned";

export interface UserChairIntervention {
  action:
    | "inject_guidance"
    | "rule_disagreement"
    | "set_budget_limit"
    | "pause_discussion"
    | "resume_discussion"
    | "adjourn_and_execute";
  targetTopicId?: string;
  guidance?: string;
  ruling?: string;
  maxRounds?: number;
  timestamp: string;
}

export interface ModelConferenceSnapshot {
  taskId: string;
  taskTitle: string;
  status: ConferenceStatus;
  round: number;
  maxRounds: number;
  conveningReason: string;
  participants: ConferenceParticipant[];
  whiteboard: WhiteboardItem[];
  userInterventions: UserChairIntervention[];
  hasDisagreements: boolean;
  totalCostUsd: number;
}

export class ModelConferenceRoom {
  private static readonly rooms = new Map<string, ModelConferenceRoom>();

  readonly taskId: string;
  readonly taskTitle: string;
  readonly conveningReason: string;
  private status: ConferenceStatus = "convened";
  private round = 1;
  private maxRounds = 2; // Strict bound to prevent runaway token spend
  private readonly participants = new Map<string, ConferenceParticipant>();
  private readonly whiteboard: WhiteboardItem[] = [];
  private readonly userInterventions: UserChairIntervention[] = [];

  constructor(taskId: string, taskTitle: string, conveningReason: string, maxRounds = 2) {
    this.taskId = taskId;
    this.taskTitle = taskTitle;
    this.conveningReason = conveningReason;
    this.maxRounds = Math.max(1, maxRounds);
    ModelConferenceRoom.rooms.set(taskId, this);
  }

  static get(taskId: string): ModelConferenceRoom | undefined {
    return ModelConferenceRoom.rooms.get(taskId);
  }

  static clear(): void {
    ModelConferenceRoom.rooms.clear();
  }

  static getOrCreate(
    taskId: string,
    taskTitle: string,
    conveningReason: string,
    maxRounds = 2
  ): ModelConferenceRoom {
    const existing = ModelConferenceRoom.rooms.get(taskId);
    if (existing) return existing;
    return new ModelConferenceRoom(taskId, taskTitle, conveningReason, maxRounds);
  }

  addParticipant(participant: ConferenceParticipant): void {
    this.participants.set(participant.id, { ...participant });
  }

  postToWhiteboard(input: {
    authorId: string;
    topic: string;
    kind: WhiteboardItemKind;
    content: string;
    evidenceReferences?: string[];
  }): WhiteboardItem {
    const participant = this.participants.get(input.authorId);
    const authorName = participant?.displayName ?? input.authorId;

    const item: WhiteboardItem = {
      id: `wb_${randomUUID().slice(0, 8)}`,
      authorId: input.authorId,
      authorName,
      topic: input.topic,
      kind: input.kind,
      content: input.content,
      evidenceReferences: input.evidenceReferences ?? [],
      createdAt: new Date().toISOString()
    };

    this.whiteboard.push(item);
    if (item.kind === "disagreement") {
      this.status = "in_debate";
    }
    return item;
  }

  /**
   * User Chair Seat intervention: The human sits at the head of the conference room
   * and can guide, arbitrate, or conclude the meeting.
   */
  chairIntervention(intervention: Omit<UserChairIntervention, "timestamp">): UserChairIntervention {
    const record: UserChairIntervention = {
      ...intervention,
      timestamp: new Date().toISOString()
    };
    this.userInterventions.push(record);

    switch (intervention.action) {
      case "inject_guidance":
        this.status = "user_intervened";
        this.postToWhiteboard({
          authorId: "user_chair",
          topic: intervention.targetTopicId ?? "general_guidance",
          kind: "consensus",
          content: `[User Chair Guidance]: ${intervention.guidance ?? "Proceed with user directives."}`
        });
        break;

      case "rule_disagreement":
        this.status = "user_intervened";
        this.postToWhiteboard({
          authorId: "user_chair",
          topic: intervention.targetTopicId ?? "disagreement_ruling",
          kind: "consensus",
          content: `[User Chair Ruling]: ${intervention.ruling ?? "Disagreement resolved by chair."}`
        });
        break;

      case "set_budget_limit":
        if (intervention.maxRounds && Number.isSafeInteger(intervention.maxRounds)) {
          this.maxRounds = intervention.maxRounds;
        }
        break;

      case "pause_discussion":
        this.status = "user_intervened";
        break;

      case "adjourn_and_execute":
        this.status = "adjourned";
        this.postToWhiteboard({
          authorId: "user_chair",
          topic: "adjournment",
          kind: "consensus",
          content: "Conference adjourned by User Chair. Agents dispatched back to execution containers."
        });
        break;
    }

    return record;
  }

  /**
   * Returns explicit Chair Seat guidance and disagreement rulings to bind into execution prompts.
   */
  activeDirectives(): string[] {
    const directives: string[] = [];
    for (const entry of this.userInterventions) {
      if (entry.action === "inject_guidance" && entry.guidance?.trim()) {
        directives.push(`Chair Guidance${entry.targetTopicId ? ` (${entry.targetTopicId})` : ""}: ${entry.guidance.trim()}`);
      } else if (entry.action === "rule_disagreement" && (entry.ruling?.trim() || entry.guidance?.trim())) {
        directives.push(`Chair Ruling${entry.targetTopicId ? ` (${entry.targetTopicId})` : ""}: ${(entry.ruling ?? entry.guidance)!.trim()}`);
      }
    }
    return directives;
  }

  advanceRound(): boolean {
    if (this.round >= this.maxRounds || this.status === "adjourned") {
      this.status = "adjourned";
      return false; // Reached limit
    }
    this.round += 1;
    return true;
  }

  getSnapshot(): ModelConferenceSnapshot {
    const participants = Array.from(this.participants.values());
    const totalCostUsd = participants.reduce((sum, p) => sum + p.costToDateUsd, 0);
    const hasDisagreements = this.whiteboard.some((item) => item.kind === "disagreement");

    return {
      taskId: this.taskId,
      taskTitle: this.taskTitle,
      status: this.status,
      round: this.round,
      maxRounds: this.maxRounds,
      conveningReason: this.conveningReason,
      participants,
      whiteboard: [...this.whiteboard],
      userInterventions: [...this.userInterventions],
      hasDisagreements,
      totalCostUsd
    };
  }
}
