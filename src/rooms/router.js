export function createRoomsHttpHandler({ roomService, sendJson, readJsonBody, localWorkrooms = false }) {
  const roomMsgIdempotencyCache = new Map();
  const ROOM_MSG_IDEMPOTENCY_WINDOW_MS = 5 * 60 * 1000;
  const ROOM_MSG_IDEMPOTENCY_MAX = 256;

  function pruneRoomIdempotency(nowMs = Date.now()) {
    for (const [k, entry] of roomMsgIdempotencyCache.entries()) {
      if (!entry || (!entry.pending && entry.expiresAt <= nowMs)) {
        roomMsgIdempotencyCache.delete(k);
      }
    }
    while (roomMsgIdempotencyCache.size > ROOM_MSG_IDEMPOTENCY_MAX) {
      const oldestKey = roomMsgIdempotencyCache.keys().next().value;
      if (!oldestKey) break;
      roomMsgIdempotencyCache.delete(oldestKey);
    }
  }

  return async function handleRoomsRoute(req, res, url, { isAuthenticated = false } = {}) {
    const pathname = url.pathname;
    if (localWorkrooms && pathname.startsWith("/api/ui/rooms") &&
        (!isAuthenticated || !/^\/api\/ui\/rooms(?:\/[\w-]+(?:\/(?:members(?:\/[\w-]+)?|messages(?:\/clear)?|context|kill))?)?$/.test(pathname))) {
      sendJson(res, 404, { ok: false, error: "Not Found" });
      return true;
    }

    // Inbound webhook endpoint supports trigger-level token auth even without UI cookie
    const webhookMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/webhooks\/([^/]+)$/);
    if (webhookMatch && req.method === "POST") {
      const roomId = decodeURIComponent(webhookMatch[1]);
      const triggerId = decodeURIComponent(webhookMatch[2]);
      const body = await readJsonBody(req).catch(() => ({}));
      const token = String(url.searchParams.get("token") || "").trim();
      const result = await roomService.handleInboundWebhook(roomId, triggerId, {
        token,
        headers: req.headers || {},
        body,
      });
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return true;
    }

    if (
      !pathname.startsWith("/api/ui/rooms") &&
      !pathname.startsWith("/api/ui/bot-templates") &&
      !pathname.startsWith("/api/ui/questions") &&
      !pathname.startsWith("/api/ui/policy")
    ) {
      return false;
    }

    if (!isAuthenticated) {
      sendJson(res, 401, { ok: false, error: "Authorization required." });
      return true;
    }

    try {
      // Global POLICY.md & POLICY_ACK config
      if (pathname === "/api/ui/policy") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, policy: roomService.getGlobalPolicy() });
          return true;
        }
        if (req.method === "PUT" || req.method === "PATCH" || req.method === "POST") {
          const body = await readJsonBody(req);
          const policy = roomService.saveGlobalPolicy(body || {});
          sendJson(res, 200, { ok: true, policy });
          return true;
        }
      }

      // Async durable ask_user questions inbox
      if (pathname === "/api/ui/questions") {
        if (req.method === "GET") {
          const status = String(url.searchParams.get("status") || "").trim();
          const roomId = String(url.searchParams.get("roomId") || "").trim();
          const sessionKey = String(url.searchParams.get("sessionKey") || "").trim();
          const limit = Number(url.searchParams.get("limit") || 50) || 50;
          const questions = roomService.listPendingQuestions({ status, roomId, sessionKey, limit });
          sendJson(res, 200, {
            ok: true,
            questions,
            pendingCount: roomService.countPendingQuestions(),
          });
          return true;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const created = await roomService.createPendingQuestion(body || {});
          sendJson(res, 201, created);
          return true;
        }
      }
      const qAnswerMatch = pathname.match(/^\/api\/ui\/questions\/([^/]+)\/answer$/);
      if (qAnswerMatch && req.method === "POST") {
        const questionId = decodeURIComponent(qAnswerMatch[1]);
        const body = await readJsonBody(req);
        const result = await roomService.answerPendingQuestion(questionId, body || {});
        sendJson(res, 200, result);
        return true;
      }
      const qDismissMatch = pathname.match(/^\/api\/ui\/questions\/([^/]+)\/dismiss$/);
      if (qDismissMatch && req.method === "POST") {
        const questionId = decodeURIComponent(qDismissMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = roomService.dismissPendingQuestion(questionId, body || {});
        sendJson(res, result ? 200 : 404, {
          ok: Boolean(result),
          question: result,
          pendingCount: roomService.countPendingQuestions(),
        });
        return true;
      }

      // Bot Templates CRUD
      if (pathname === "/api/ui/bot-templates") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, templates: roomService.listTemplates() });
          return true;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const template = roomService.upsertTemplate(body || {});
          sendJson(res, 201, { ok: true, template });
          return true;
        }
      }
      const tplMatch = pathname.match(/^\/api\/ui\/bot-templates\/([^/]+)$/);
      if (tplMatch) {
        const tplId = decodeURIComponent(tplMatch[1]);
        if (req.method === "GET") {
          const tpl = roomService.getTemplate(tplId);
          if (!tpl) {
            sendJson(res, 404, { ok: false, error: "Bot template not found." });
            return true;
          }
          sendJson(res, 200, { ok: true, template: tpl });
          return true;
        }
        if (req.method === "PATCH" || req.method === "PUT") {
          const body = await readJsonBody(req);
          const template = roomService.upsertTemplate({ ...(body || {}), id: tplId });
          sendJson(res, 200, { ok: true, template });
          return true;
        }
        if (req.method === "DELETE") {
          const deleted = roomService.deleteTemplate(tplId);
          sendJson(res, deleted ? 200 : 404, { ok: deleted });
          return true;
        }
      }

      // Global Owner Identity Profile (shared across owned devices)
      if (pathname === "/api/ui/rooms/profile") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, profile: roomService.getOwnerProfile() });
          return true;
        }
        if (req.method === "PATCH" || req.method === "PUT" || req.method === "POST") {
          const body = await readJsonBody(req);
          const profile = roomService.saveOwnerProfile(body || {});
          sendJson(res, 200, { ok: true, profile });
          return true;
        }
      }

      // Rooms Collection
      if (pathname === "/api/ui/rooms") {
        if (req.method === "GET") {
          sendJson(res, 200, {
            ok: true,
            rooms: roomService.listRooms(),
            templates: roomService.listTemplates(),
            ownerProfile: roomService.getOwnerProfile(),
          });
          return true;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const detail = roomService.createRoom(body || {});
          sendJson(res, 201, { ok: true, ...detail });
          return true;
        }
      }

      // Room Detail
      const roomMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        if (req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 100) || 100;
          const detail = roomService.getRoomDetail(roomId, { limit });
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "Room not found." });
            return true;
          }
          sendJson(res, 200, { ok: true, ...detail });
          return true;
        }
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          const allowed = ["title", "announcement", "masterMemberId", "pinned", "muted", "showMemberNicknames"];
          if (localWorkrooms && Object.keys(body).some((key) => !allowed.includes(key))) {
            throw new Error("Local workrooms use explicit mentions and bound project directories.");
          }
          const detail = roomService.updateRoom(roomId, body || {});
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "Room not found." });
            return true;
          }
          sendJson(res, 200, { ok: true, ...detail });
          return true;
        }
        if (req.method === "DELETE") {
          const deleted = await roomService.deleteRoom(roomId);
          sendJson(
            res,
            deleted ? 200 : 404,
            deleted ? { ok: true, deletedId: roomId } : { ok: false, error: "Room not found." }
          );
          return true;
        }
      }

      // Room Members
      const membersMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/members$/);
      if (membersMatch && req.method === "POST") {
        const roomId = decodeURIComponent(membersMatch[1]);
        const body = await readJsonBody(req);
        const mode = String(body?.mode || body?.kind || "bind").toLowerCase();
        if (localWorkrooms && (mode !== "bind" || body?.botId || body?.templateId)) {
          throw new Error("Only existing local sessions can join this workroom.");
        }
        const member =
          mode === "human"
            ? roomService.addHumanMember(roomId, body || {})
            : body?.botId
            ? await roomService.bindBotMember(roomId, body || {})
            : mode === "template" || mode === "template_session" || body?.templateId
            ? await roomService.addMemberFromTemplate(roomId, body || {})
            : roomService.bindExistingSessionMember(roomId, body || {});
        const detail = roomService.getRoomDetail(roomId);
        sendJson(res, 201, { ok: true, member, ...detail });
        return true;
      }

      const memberPolicyAckMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/members\/([^/]+)\/policy-ack$/);
      if (memberPolicyAckMatch && req.method === "POST") {
        const roomId = decodeURIComponent(memberPolicyAckMatch[1]);
        const memberId = decodeURIComponent(memberPolicyAckMatch[2]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = roomService.ackMemberPolicy(roomId, memberId, body || {});
        sendJson(res, 200, { ok: true, ...result, ...roomService.getRoomDetail(roomId) });
        return true;
      }

      const memberMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/members\/([^/]+)$/);
      if (memberMatch) {
        const roomId = decodeURIComponent(memberMatch[1]);
        const memberId = decodeURIComponent(memberMatch[2]);
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          if (localWorkrooms && Object.keys(body).some((key) => !["setMaster", "nickname"].includes(key))) {
            throw new Error("Rebind the original conversation to change its identity or project.");
          }
          const member = roomService.updateMember(roomId, memberId, body || {});
          if (!member) {
            sendJson(res, 404, { ok: false, error: "Member not found." });
            return true;
          }
          sendJson(res, 200, { ok: true, member, ...roomService.getRoomDetail(roomId) });
          return true;
        }
        if (req.method === "DELETE") {
          const removed = roomService.removeMember(roomId, memberId);
          sendJson(res, removed ? 200 : 404, {
            ok: removed,
            ...(removed ? roomService.getRoomDetail(roomId) : {}),
          });
          return true;
        }
      }

      // Clear Room Messages
      const clearMsgsMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/messages\/clear$/);
      if (clearMsgsMatch && req.method === "POST") {
        const roomId = decodeURIComponent(clearMsgsMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await roomService.clearRoomMessages(roomId, body || {});
        sendJson(res, 200, { ...result, ...roomService.getRoomDetail(roomId) });
        return true;
      }

      // Leave Room (non-owner human member)
      const leaveMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/leave$/);
      if (leaveMatch && req.method === "POST") {
        const roomId = decodeURIComponent(leaveMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = roomService.leaveRoom(roomId, body || {});
        sendJson(res, 200, result);
        return true;
      }

      // Room Messages
      const messagesMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/messages$/);
      if (messagesMatch && req.method === "POST") {
        const roomId = decodeURIComponent(messagesMatch[1]);
        const body = await readJsonBody(req, 512 * 1024);
        const headerIdemp = req.headers?.["x-idempotency-key"] || req.headers?.["idempotency-key"] || "";
        const clientMsgId = String(body?.clientMsgId || headerIdemp || "").trim().slice(0, 128);
        const payload = clientMsgId ? { ...(body || {}), clientMsgId } : body || {};
        if (clientMsgId) {
          const tsNow = Date.now();
          pruneRoomIdempotency(tsNow);
          const dedupKey = `${roomId}::${clientMsgId}`;
          const existing = roomMsgIdempotencyCache.get(dedupKey);
          if (existing && (existing.pending || existing.expiresAt > tsNow)) {
            existing.expiresAt = tsNow + ROOM_MSG_IDEMPOTENCY_WINDOW_MS;
            if (existing.pending && existing.promise) {
              const awaited = await existing.promise.catch(() => null);
              if (awaited) {
                existing.expiresAt = Date.now() + ROOM_MSG_IDEMPOTENCY_WINDOW_MS;
                sendJson(res, 200, { ...awaited, deduplicated: true, detail: roomService.getRoomDetail(roomId) });
                return true;
              }
            } else if (existing.result) {
              sendJson(res, 200, { ...existing.result, deduplicated: true, detail: roomService.getRoomDetail(roomId) });
              return true;
            }
          }
          const msgPromise = roomService.postHumanMessage(roomId, payload);
          roomMsgIdempotencyCache.set(dedupKey, {
            pending: true,
            promise: msgPromise,
            result: null,
            expiresAt: tsNow + ROOM_MSG_IDEMPOTENCY_WINDOW_MS,
          });
          try {
            const resObj = await msgPromise;
            roomMsgIdempotencyCache.set(dedupKey, {
              pending: false,
              promise: null,
              result: resObj,
              expiresAt: Date.now() + ROOM_MSG_IDEMPOTENCY_WINDOW_MS,
            });
            sendJson(res, 200, { ...resObj, detail: roomService.getRoomDetail(roomId) });
          } catch (err) {
            roomMsgIdempotencyCache.delete(dedupKey);
            throw err;
          }
          return true;
        }
        const resObj = await roomService.postHumanMessage(roomId, payload);
        sendJson(res, 200, { ...resObj, detail: roomService.getRoomDetail(roomId) });
        return true;
      }

      // Room Context Lookup by Anchor URI
      const ctxMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/context$/);
      if (ctxMatch && req.method === "GET") {
        const roomId = decodeURIComponent(ctxMatch[1]);
        const anchor = String(url.searchParams.get("anchor") || "").trim();
        const around = Number(url.searchParams.get("around") || 6) || 6;
        const limit = Number(url.searchParams.get("limit") || 20) || 20;
        const result = roomService.readRoomContext({ roomId, anchor, around, limit });
        sendJson(res, 200, result);
        return true;
      }

      // Room Kill-Switch
      const killMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/kill$/);
      if (killMatch && req.method === "POST") {
        const roomId = decodeURIComponent(killMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await roomService.killRoom(roomId, body || {});
        sendJson(res, 200, { ...result, detail: roomService.getRoomDetail(roomId) });
        return true;
      }

      // Room Triggers
      const triggersMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/triggers$/);
      if (triggersMatch) {
        const roomId = decodeURIComponent(triggersMatch[1]);
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, triggers: roomService.listTriggers(roomId) });
          return true;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const trigger = roomService.createTrigger(roomId, body || {});
          sendJson(res, 201, { ok: true, trigger, triggers: roomService.listTriggers(roomId) });
          return true;
        }
      }

      const triggerFireMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/triggers\/([^/]+)\/fire$/);
      if (triggerFireMatch && req.method === "POST") {
        const roomId = decodeURIComponent(triggerFireMatch[1]);
        const triggerId = decodeURIComponent(triggerFireMatch[2]);
        const result = await roomService.runScheduleProbeTrigger(roomId, triggerId);
        sendJson(res, 200, { ...result, triggers: roomService.listTriggers(roomId) });
        return true;
      }

      const triggerMatch = pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/triggers\/([^/]+)$/);
      if (triggerMatch) {
        const roomId = decodeURIComponent(triggerMatch[1]);
        const triggerId = decodeURIComponent(triggerMatch[2]);
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          const trigger = roomService.updateTrigger(roomId, triggerId, body || {});
          if (!trigger) {
            sendJson(res, 404, { ok: false, error: "Trigger not found." });
            return true;
          }
          sendJson(res, 200, { ok: true, trigger, triggers: roomService.listTriggers(roomId) });
          return true;
        }
        if (req.method === "DELETE") {
          const deleted = roomService.deleteTrigger(roomId, triggerId);
          sendJson(res, deleted ? 200 : 404, { ok: deleted, triggers: roomService.listTriggers(roomId) });
          return true;
        }
      }

      sendJson(res, 404, { ok: false, error: "Room endpoint not found." });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  };
}
