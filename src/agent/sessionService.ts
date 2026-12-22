import { getDb } from "../db/index.js";

export interface ChatTurnMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

export interface MentionedEntityRef {
  id: string;
  name: string;
}

export type PendingAgentAction =
  | {
      actionType: "add_memory";
      target_id: string;
      target_name: string;
      rule_type: "grace_period" | "intervention_watch";
      valid_until: string;
      reason: string;
      summary: string;
    }
  | {
      actionType: "delete_memory";
      delete_id: number;
      summary: string;
    }
  | {
      actionType: "trigger_inspection";
      target_period?: string;
      summary: string;
    };

export interface ChatSessionState {
  sessionId: string;
  messages: ChatTurnMessage[];
  mentionedEntities: MentionedEntityRef[];
  pendingAction: PendingAgentAction | null;
}

const MAX_SESSION_MESSAGES = 16; // 保留最近 8 轮对话

export class ChatSessionService {
  public load(sessionId = "default"): ChatSessionState {
    const cleanId = sessionId.trim() || "default";
    const db = getDb();
    const row = db
      .prepare("SELECT history_json, pending_action_json FROM chat_sessions WHERE session_id = ?")
      .get(cleanId) as { history_json?: string; pending_action_json?: string | null } | undefined;

    if (!row?.history_json) {
      return {
        sessionId: cleanId,
        messages: [],
        mentionedEntities: [],
        pendingAction: null,
      };
    }

    let messages: ChatTurnMessage[] = [];
    let mentionedEntities: MentionedEntityRef[] = [];
    try {
      const parsed = JSON.parse(row.history_json) as {
        messages?: ChatTurnMessage[];
        mentionedEntities?: MentionedEntityRef[];
      };
      if (Array.isArray(parsed.messages)) messages = parsed.messages;
      if (Array.isArray(parsed.mentionedEntities)) mentionedEntities = parsed.mentionedEntities;
    } catch {
      // ignore corrupted history
    }

    let pendingAction: PendingAgentAction | null = null;
    if (row.pending_action_json) {
      try {
        pendingAction = JSON.parse(row.pending_action_json) as PendingAgentAction;
      } catch {
        pendingAction = null;
      }
    }

    return {
      sessionId: cleanId,
      messages,
      mentionedEntities,
      pendingAction,
    };
  }

  public save(state: ChatSessionState): void {
    const db = getDb();
    const trimmedMessages = state.messages.slice(-MAX_SESSION_MESSAGES);
    const trimmedEntities = state.mentionedEntities.slice(0, 20);
    const historyJson = JSON.stringify({
      messages: trimmedMessages,
      mentionedEntities: trimmedEntities,
    });
    const pendingJson = state.pendingAction ? JSON.stringify(state.pendingAction) : null;
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO chat_sessions (session_id, history_json, pending_action_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        history_json = excluded.history_json,
        pending_action_json = excluded.pending_action_json,
        updated_at = excluded.updated_at
    `).run(state.sessionId, historyJson, pendingJson, nowIso);
  }

  public clear(sessionId = "default"): void {
    const db = getDb();
    db.prepare("DELETE FROM chat_sessions WHERE session_id = ?").run(sessionId.trim() || "default");
  }
}

const ORDINAL_CN: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
};

/**
 * 解析中文指代词（如“第一个”、“第2个”、“前两个”、“刚才那个”、“它”）到上一轮提到的实体列表
 */
export function resolveContextualEntityRefs(
  text: string,
  mentionedEntities: MentionedEntityRef[]
): MentionedEntityRef[] {
  if (!mentionedEntities || mentionedEntities.length === 0) return [];

  // 批量指代：“前两个 / 前2个 / 前三个”
  const firstN = text.match(/前\s*(\d+|[一二两三四五])\s*个/);
  if (firstN) {
    const raw = firstN[1];
    const n = ORDINAL_CN[raw] ?? Number(raw);
    if (n >= 1) {
      return mentionedEntities.slice(0, n);
    }
  }

  // 序数指代：“第一个 / 第2个 / 第3家”
  const ordMatch = text.match(/第\s*(\d+|[一二三四五])\s*(?:个|家|位)?/);
  if (ordMatch) {
    const raw = ordMatch[1];
    const idx = (ORDINAL_CN[raw] ?? Number(raw)) - 1;
    if (idx >= 0 && idx < mentionedEntities.length) {
      return [mentionedEntities[idx]];
    }
  }

  // 单数回指：“刚才那个 / 上面那个 / 这家 / 该客户 / 这个租户 / 给他 / 给它”
  if (/(刚才那个|上面那个|上一[个家]|这[个家位](?:客户|租户|主体)?|该(?:客户|租户|主体)|给[它他她]|帮[它他她])/.test(text)) {
    return [mentionedEntities[0]];
  }

  return [];
}

/**
 * 从回复文本中按出现顺序提取提及到的已知实体，用于下一轮指代消歧
 */
export function extractMentionedEntitiesFromReply(
  replyText: string,
  knownEntities: Array<{ id: string; name: string }>
): MentionedEntityRef[] {
  const hits: Array<{ pos: number; ref: MentionedEntityRef }> = [];
  for (const e of knownEntities) {
    const byId = replyText.indexOf(e.id);
    const byName = replyText.indexOf(e.name);
    const pos =
      byId >= 0 && byName >= 0 ? Math.min(byId, byName) : byId >= 0 ? byId : byName;
    if (pos >= 0) {
      hits.push({ pos, ref: { id: e.id, name: e.name } });
    }
  }
  hits.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const ordered: MentionedEntityRef[] = [];
  for (const h of hits) {
    if (!seen.has(h.ref.id)) {
      seen.add(h.ref.id);
      ordered.push(h.ref);
    }
  }
  return ordered;
}
