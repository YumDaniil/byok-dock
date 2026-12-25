import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { TeamError, MAX_VOTE_DURATION_HOURS } from './team.mjs';

/**
 * Голосование за удаление ключей (v0.9.0): изначальных (provider) и BYOK (byok).
 *
 * - начать может любое активное устройство команды, включая участника;
 * - голосуют владелец и основные; участники — если включены в настройках
 *   или получили vote.participate;
 * - «Да» > «Нет» строго → удалить; равенство/нет большинства → ключ остаётся;
 * - «Пропустить» и не голосовавшие не учитываются;
 * - конец: срок (таймер или дата/время) либо все имеющие право проголосовали;
 * - голос идемпотентен (повтор того же выбора ничего не меняет);
 * - удаление применяется только этим модулем через обработчик (не напрямую).
 */

export const VOTES_SCHEMA_VERSION = 1;
export const VOTE_CHOICES = Object.freeze(['yes', 'no', 'skip']);
export const VOTE_KEY_KINDS = Object.freeze(['provider', 'byok']);

export class VoteError extends TeamError {
  constructor(message, code = 'VOTE_ERROR') {
    super(message, code);
    this.name = 'VoteError';
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isValidDateString(value) {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function cleanKeyId(value) {
  const id = String(value === undefined || value === null ? '' : value).trim();
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new VoteError('Некорректный идентификатор ключа для голосования', 'VOTE_BAD_KEY');
  }
  return id;
}

function cleanLabel(value) {
  if (value === undefined || value === null) return null;
  const label = String(value).trim();
  if (!label || label.length > 64 || /[\u0000-\u001f\u007f]/.test(label)) return null;
  return label;
}

export class VoteStore {
  constructor({ home, teamStore, now = () => Date.now(), logger = () => {} } = {}) {
    if (!home) throw new VoteError('Не задан каталог данных устройства', 'VOTE_NO_HOME');
    if (!teamStore) throw new VoteError('Не задано хранилище команды', 'VOTE_NO_TEAM');
    this.home = home;
    this.teamStore = teamStore;
    this.now = now;
    this.logger = logger;
    this.file = path.join(home, 'team-votes.json');
    this._data = undefined;
    this.deletionHandler = null;
  }

  setDeletionHandler(handler) {
    this.deletionHandler = typeof handler === 'function' ? handler : null;
  }

  _read() {
    if (this._data !== undefined) return this._data;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== VOTES_SCHEMA_VERSION) {
        throw new VoteError('Файл голосований повреждён', 'VOTE_INVALID');
      }
      if (!parsed.proposals || typeof parsed.proposals !== 'object' || Array.isArray(parsed.proposals)) {
        throw new VoteError('Файл голосований повреждён', 'VOTE_INVALID');
      }
      this._data = { schemaVersion: VOTES_SCHEMA_VERSION, proposals: parsed.proposals };
      return this._data;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._data = { schemaVersion: VOTES_SCHEMA_VERSION, proposals: {} };
        return this._data;
      }
      if (err instanceof VoteError) throw err;
      throw new VoteError('Не удалось прочитать team-votes.json', 'VOTE_INVALID');
    }
  }

  _write() {
    writeFileAtomic(this.file, `${JSON.stringify(this._data, null, 2)}\n`, 0o600);
  }

  _team() {
    const team = this.teamStore.getTeam();
    if (!team) throw new VoteError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    return team;
  }

  _activeMember(team, deviceId) {
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member) throw new VoteError('Устройство не входит в команду', 'VOTE_NOT_MEMBER');
    if (member.revokedAt) throw new VoteError('Устройство отозвано', 'VOTE_REVOKED');
    return member;
  }

  _eligibleIds(team, settings) {
    return team.members
      .filter((m) => !m.revokedAt && this.teamStore.isVoteEligible(m.deviceId, team, settings))
      .map((m) => m.deviceId);
  }

  _counts(proposal) {
    let yes = 0;
    let no = 0;
    let skip = 0;
    for (const vote of Object.values(proposal.votes || {})) {
      if (vote.choice === 'yes') yes += 1;
      else if (vote.choice === 'no') no += 1;
      else if (vote.choice === 'skip') skip += 1;
    }
    const eligible = Array.isArray(proposal.eligible) ? proposal.eligible : [];
    const voted = eligible.filter((id) => proposal.votes && proposal.votes[id]).length;
    return { yes, no, skip, total: eligible.length, voted, absent: Math.max(0, eligible.length - voted) };
  }

  _allVoted(proposal) {
    const eligible = Array.isArray(proposal.eligible) ? proposal.eligible : [];
    return eligible.length > 0 && eligible.every((id) => proposal.votes && proposal.votes[id]);
  }

  _applyPassed(proposal) {
    if (proposal.status !== 'passed' || proposal.appliedAt) return true;
    if (!this.deletionHandler) {
      proposal.applyError = 'VOTE_NO_HANDLER';
      return false;
    }
    try {
      const result = this.deletionHandler(proposal);
      if (result === false) {
        proposal.applyError = 'VOTE_APPLY_PENDING';
        return false;
      }
      proposal.appliedAt = iso(this.now());
      proposal.applyError = null;
      return true;
    } catch (err) {
      proposal.applyError = err && err.code ? err.code : 'VOTE_APPLY_FAILED';
      return false;
    }
  }

  _finalize(proposal, reason) {
    if (proposal.status !== 'open') return false;
    const counts = this._counts(proposal);
    // Учитываются только «Да» и «Нет»; «Пропустить» и не голосовавшие — нет.
    const passed = counts.yes > counts.no;
    proposal.status = passed ? 'passed' : 'rejected';
    proposal.result = {
      yes: counts.yes,
      no: counts.no,
      skip: counts.skip,
      absent: counts.absent,
      eligible: counts.total,
      voted: counts.voted,
      passed,
      reason,
      decidedAt: iso(this.now()),
    };
    proposal.version += 1;
    if (passed) this._applyPassed(proposal);
    return true;
  }

  _maybeFinalize(proposal, nowMs, reason = null, force = false) {
    if (proposal.status !== 'open') return false;
    const deadlineMs = Date.parse(proposal.deadlineAt);
    const expired = Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
    const allVoted = this._allVoted(proposal);
    if (force || allVoted || expired) {
      return this._finalize(proposal, reason || (allVoted ? 'all-voted' : 'deadline'));
    }
    return false;
  }

  /** Начать голосование за удаление ключа. По умолчанию 24 часа. */
  startProposal({
    keyKind,
    keyId,
    keyLabel = null,
    deadlineKind = 'duration',
    durationHours = null,
    deadlineAt = null,
    actorId = null,
    nowMs = null,
  } = {}) {
    const team = this._team();
    const actor = this._activeMember(team, actorId || this.teamStore.ensureIdentity().deviceId);
    if (!VOTE_KEY_KINDS.includes(keyKind)) throw new VoteError('Категория ключа: provider или byok', 'VOTE_BAD_KIND');
    const cleanId = cleanKeyId(keyId);
    const data = this._read();
    for (const existing of Object.values(data.proposals)) {
      if (existing.status === 'open' && existing.keyKind === keyKind && existing.keyId === cleanId) {
        throw new VoteError('Голосование за удаление этого ключа уже идёт', 'VOTE_ALREADY_OPEN');
      }
    }
    const current = typeof nowMs === 'number' ? nowMs : this.now();
    let kind = deadlineKind;
    let hours = null;
    let deadlineMs;
    if (kind === 'datetime') {
      if (!isValidDateString(deadlineAt)) throw new VoteError('Укажите дату/время окончания голосования', 'VOTE_BAD_DEADLINE');
      deadlineMs = Date.parse(deadlineAt);
      if (deadlineMs <= current) throw new VoteError('Дата окончания голосования должна быть в будущем', 'VOTE_BAD_DEADLINE');
      if (deadlineMs - current > MAX_VOTE_DURATION_HOURS * 3600_000) {
        throw new VoteError('Слишком далёкая дата окончания голосования', 'VOTE_BAD_DEADLINE');
      }
    } else if (kind === 'duration') {
      const rawHours = durationHours === null || durationHours === undefined
        ? Number(this.teamStore.getSettings().vote.defaultDurationHours)
        : Number(durationHours);
      if (!Number.isFinite(rawHours) || rawHours <= 0 || rawHours > MAX_VOTE_DURATION_HOURS) {
        throw new VoteError('Длительность голосования должна быть больше нуля (до 100 лет)', 'VOTE_BAD_DEADLINE');
      }
      hours = rawHours;
      deadlineMs = current + Math.round(hours * 3600_000);
    } else {
      throw new VoteError('Тип окончания голосования: duration или datetime', 'VOTE_BAD_DEADLINE');
    }
    const settings = this.teamStore.getSettings();
    const eligible = this._eligibleIds(team, settings);
    if (eligible.length === 0) throw new VoteError('В команде нет устройств с правом голоса', 'VOTE_NO_ELIGIBLE');
    const id = `vote_${crypto.randomBytes(8).toString('hex')}`;
    const proposal = {
      id,
      keyKind,
      keyId: cleanId,
      keyLabel: cleanLabel(keyLabel) || (keyKind === 'provider' ? cleanId : cleanId),
      initiatedBy: actor.deviceId,
      createdAt: iso(current),
      deadlineKind: kind,
      durationHours: hours,
      deadlineAt: iso(deadlineMs),
      eligible,
      votes: {},
      status: 'open',
      result: null,
      appliedAt: null,
      applyError: null,
      version: 1,
    };
    data.proposals[id] = proposal;
    this._write();
    return this._publicProposal(proposal, { deviceId: null });
  }

  /** Голос: yes/no/skip. Идемпотентен для того же выбора. */
  vote({ proposalId, choice, actorId = null } = {}) {
    const team = this._team();
    const actor = this._activeMember(team, actorId || this.teamStore.ensureIdentity().deviceId);
    if (!VOTE_CHOICES.includes(choice)) throw new VoteError('Голос: yes (Да), no (Нет) или skip (Пропустить)', 'VOTE_BAD_CHOICE');
    const data = this._read();
    const proposal = data.proposals[proposalId];
    if (!proposal) throw new VoteError('Голосование не найдено', 'VOTE_NOT_FOUND');
    const current = this.now();
    if (proposal.status === 'open') {
      if (!proposal.eligible.includes(actor.deviceId)) {
        throw new VoteError('Это устройство не голосует в данном голосовании', 'VOTE_NOT_ELIGIBLE');
      }
      const existing = proposal.votes[actor.deviceId];
      if (existing) {
        if (existing.choice === choice) {
          // Повторный голос тем же выбором — идемпотентно, счётчик не меняется.
          return this._publicProposal(proposal, { deviceId: actor.deviceId });
        }
        throw new VoteError('Голос уже учтён и не может быть изменён', 'VOTE_ALREADY_VOTED');
      }
      const deadlineMs = Date.parse(proposal.deadlineAt);
      if (current >= deadlineMs) {
        const changed = this._maybeFinalize(proposal, current, 'deadline');
        if (changed) this._write();
        throw new VoteError('Срок голосования истёк', 'VOTE_CLOSED');
      }
      proposal.votes[actor.deviceId] = { choice, at: iso(current) };
      proposal.version += 1;
      this._maybeFinalize(proposal, current, 'all-voted');
      this._write();
      return this._publicProposal(proposal, { deviceId: actor.deviceId });
    }
    // Голосование уже завершено: повтор того же выбора просто возвращает состояние.
    if (proposal.votes[actor.deviceId] && proposal.votes[actor.deviceId].choice === choice) {
      return this._publicProposal(proposal, { deviceId: actor.deviceId });
    }
    throw new VoteError('Голосование уже завершено', 'VOTE_CLOSED');
  }

  /** Дозавершить голосования по сроку/всем голосам и повторить отложенные удаления. */
  sweep() {
    const team = this._team();
    const settings = this.teamStore.getSettings();
    const data = this._read();
    const current = this.now();
    let changed = false;
    const results = [];
    for (const proposal of Object.values(data.proposals)) {
      if (proposal.status === 'open') {
        // Право голоса пересчитываем: отозванные устройства выбывают, новые
        // основные/участники (по настройке) добавляются.
        const eligibleNow = this._eligibleIds(team, settings);
        let eligibleChanged = false;
        for (const id of eligibleNow) {
          if (!proposal.eligible.includes(id)) {
            proposal.eligible.push(id);
            eligibleChanged = true;
          }
        }
        const finalized = this._maybeFinalize(proposal, current, null);
        if (finalized || eligibleChanged) {
          changed = true;
          results.push(this._publicProposal(proposal, { deviceId: null }));
        }
      } else if (proposal.status === 'passed' && !proposal.appliedAt) {
        const applied = this._applyPassed(proposal);
        if (applied) {
          changed = true;
          results.push(this._publicProposal(proposal, { deviceId: null }));
        }
      }
    }
    if (changed) this._write();
    return results;
  }

  _publicProposal(proposal, { deviceId = null } = {}) {
    const team = this.teamStore.getTeam();
    const memberName = (id) => {
      const member = team && team.members.find((m) => m.deviceId === id);
      return member ? member.name : null;
    };
    const counts = this._counts(proposal);
    const current = this.now();
    const deadlineMs = Date.parse(proposal.deadlineAt);
    const myVote = deviceId && proposal.votes[deviceId] ? proposal.votes[deviceId].choice : null;
    const canVote = Boolean(deviceId)
      && proposal.status === 'open'
      && proposal.eligible.includes(deviceId)
      && !myVote
      && Number.isFinite(deadlineMs)
      && current < deadlineMs;
    const ballots = Object.entries(proposal.votes || {}).map(([id, vote]) => ({
      deviceId: id,
      name: memberName(id),
      choice: vote.choice,
      at: vote.at,
    }));
    return {
      id: proposal.id,
      keyKind: proposal.keyKind,
      keyId: proposal.keyId,
      keyLabel: proposal.keyLabel,
      initiatedBy: proposal.initiatedBy,
      initiatedByName: memberName(proposal.initiatedBy),
      createdAt: proposal.createdAt,
      deadlineKind: proposal.deadlineKind,
      durationHours: proposal.durationHours,
      deadlineAt: proposal.deadlineAt,
      eligible: [...proposal.eligible],
      eligibleCount: proposal.eligible.length,
      votes: { yes: counts.yes, no: counts.no, skip: counts.skip, voted: counts.voted, absent: counts.absent },
      status: proposal.status,
      result: proposal.result ? { ...proposal.result } : null,
      applied: Boolean(proposal.appliedAt),
      applyError: proposal.applyError || null,
      myVote,
      canVote,
      ballots,
    };
  }

  getProposal(proposalId) {
    const proposal = this._read().proposals[proposalId];
    return proposal ? clone(proposal) : null;
  }

  publicProposal(proposalId, { deviceId = null } = {}) {
    const proposal = this._read().proposals[proposalId];
    if (!proposal) throw new VoteError('Голосование не найдено', 'VOTE_NOT_FOUND');
    return this._publicProposal(proposal, { deviceId });
  }

  hasOpenFor(keyKind, keyId) {
    return Object.values(this._read().proposals).some((p) => p.status === 'open' && p.keyKind === keyKind && p.keyId === keyId);
  }

  /** Проверка, что голосование прошло (используется для удалений в sync). */
  isPassed(voteId, { keyKind = null, keyId = null } = {}) {
    if (typeof voteId !== 'string') return false;
    const proposal = this._read().proposals[voteId];
    if (!proposal || proposal.status !== 'passed') return false;
    if (keyKind && proposal.keyKind !== keyKind) return false;
    if (keyId && proposal.keyId !== keyId) return false;
    return true;
  }

  /** Снимок голосований для синхронизации (только метаданные и голоса). */
  buildSyncPayload() {
    const data = this._read();
    return {
      schemaVersion: VOTES_SCHEMA_VERSION,
      proposals: Object.values(data.proposals).map((p) => clone(p)),
    };
  }

  _sanitizeIncoming(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.id !== 'string' || !/^vote_[0-9a-f]{8,32}$/.test(raw.id)) return null;
    if (!VOTE_KEY_KINDS.includes(raw.keyKind)) return null;
    if (typeof raw.keyId !== 'string' || !raw.keyId.trim() || raw.keyId.length > 128) return null;
    if (typeof raw.initiatedBy !== 'string' || !/^dev_[0-9a-f]{16}$/.test(raw.initiatedBy)) return null;
    if (!isValidDateString(raw.createdAt) || !isValidDateString(raw.deadlineAt)) return null;
    if (!Array.isArray(raw.eligible) || raw.eligible.length === 0 || raw.eligible.length > 500) return null;
    const eligible = [];
    for (const id of raw.eligible) {
      if (typeof id !== 'string' || !/^dev_[0-9a-f]{16}$/.test(id) || eligible.includes(id)) continue;
      eligible.push(id);
    }
    if (eligible.length === 0) return null;
    const votes = {};
    if (raw.votes && typeof raw.votes === 'object' && !Array.isArray(raw.votes)) {
      for (const [id, vote] of Object.entries(raw.votes)) {
        if (!eligible.includes(id)) continue;
        if (!vote || typeof vote !== 'object' || !VOTE_CHOICES.includes(vote.choice)) continue;
        if (!isValidDateString(vote.at)) continue;
        votes[id] = { choice: vote.choice, at: vote.at };
      }
    }
    const deadlineMs = Date.parse(raw.deadlineAt);
    const createdMs = Date.parse(raw.createdAt);
    if (!Number.isFinite(deadlineMs) || !Number.isFinite(createdMs)) return null;
    if (deadlineMs <= createdMs || deadlineMs - createdMs > MAX_VOTE_DURATION_HOURS * 3600_000) return null;
    const status = raw.status === 'passed' || raw.status === 'rejected' ? raw.status : 'open';
    const proposal = {
      id: raw.id,
      keyKind: raw.keyKind,
      keyId: raw.keyId.trim(),
      keyLabel: cleanLabel(raw.keyLabel) || raw.keyId.trim(),
      initiatedBy: raw.initiatedBy,
      createdAt: iso(createdMs),
      deadlineKind: raw.deadlineKind === 'datetime' ? 'datetime' : 'duration',
      durationHours: typeof raw.durationHours === 'number' && raw.durationHours > 0 ? raw.durationHours : null,
      deadlineAt: iso(deadlineMs),
      eligible,
      votes,
      status,
      result: null,
      appliedAt: null,
      applyError: null,
      version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1,
    };
    return proposal;
  }

  /**
   * Объединение голосований: новые предложения добавляются, голоса
   * объединяются (первый голос устройства фиксируется), результат
   * пересчитывается локально; удаление применяется только при passed.
   */
  applySync(snapshot, { actorId = null } = {}) {
    const team = this._team();
    if (actorId) this._activeMember(team, actorId);
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.proposals)) {
      throw new VoteError('Некорректный снимок голосований', 'VOTE_SYNC_INVALID');
    }
    if (snapshot.proposals.length > 500) throw new VoteError('Слишком много голосований в снимке', 'VOTE_SYNC_INVALID');
    const data = this._read();
    const current = this.now();
    const summary = { added: 0, merged: 0, passed: 0, ignored: 0 };
    let changed = false;
    for (const raw of snapshot.proposals) {
      const incoming = this._sanitizeIncoming(raw);
      if (!incoming) {
        summary.ignored += 1;
        continue;
      }
      const existing = data.proposals[incoming.id];
      if (!existing) {
        const proposal = incoming;
        // Локально пересчитываем статус: чужой статус не принимаем на веру.
        proposal.status = 'open';
        proposal.result = null;
        proposal.appliedAt = null;
        data.proposals[proposal.id] = proposal;
        this._maybeFinalize(proposal, current, 'synced');
        if (proposal.status === 'passed') summary.passed += 1;
        summary.added += 1;
        changed = true;
        continue;
      }
      let touched = false;
      // Объединение голосов: первый голос устройства фиксируется.
      for (const [voterId, vote] of Object.entries(incoming.votes)) {
        if (!existing.eligible.includes(voterId)) continue;
        if (existing.votes[voterId]) continue;
        if (existing.status !== 'open') {
          // Завершённое голосование не дополняем: итог уже зафиксирован.
          continue;
        }
        existing.votes[voterId] = { choice: vote.choice, at: vote.at };
        touched = true;
      }
      for (const id of incoming.eligible) {
        if (!existing.eligible.includes(id) && existing.status === 'open') {
          existing.eligible.push(id);
          touched = true;
        }
      }
      if (!existing.keyLabel && incoming.keyLabel) {
        existing.keyLabel = incoming.keyLabel;
        touched = true;
      }
      if (existing.status === 'open') {
        if (this._maybeFinalize(existing, current, 'synced')) touched = true;
      } else if (existing.status === 'passed' && !existing.appliedAt) {
        if (this._applyPassed(existing)) touched = true;
      }
      if (touched) {
        existing.version += 1;
        summary.merged += 1;
        changed = true;
        if (existing.status === 'passed') summary.passed += 1;
      }
    }
    if (changed) this._write();
    return summary;
  }

  /** Состояние для UI/статуса: очередь голосований для этого устройства. */
  publicState({ deviceId = null } = {}) {
    const localId = deviceId || this.teamStore.ensureIdentity().deviceId;
    let team = null;
    try {
      team = this.teamStore.getTeam();
    } catch {
      team = null;
    }
    if (!team) {
      return {
        settings: { membersAllowed: false, defaultDurationHours: 24 },
        pending: [],
        open: [],
        history: [],
      };
    }
    this.sweep();
    const data = this._read();
    const current = this.now();
    const settings = this.teamStore.getSettings().vote;
    const all = Object.values(data.proposals);
    const pub = (p) => this._publicProposal(p, { deviceId: localId });
    const pending = all
      .filter((p) => p.status === 'open'
        && p.eligible.includes(localId)
        && !(p.votes && p.votes[localId])
        && Date.parse(p.deadlineAt) > current)
      .sort((a, b) => String(a.deadlineAt).localeCompare(String(b.deadlineAt)))
      .map(pub);
    const open = all.filter((p) => p.status === 'open').sort((a, b) => String(a.deadlineAt).localeCompare(String(b.deadlineAt))).map(pub);
    const history = all
      .filter((p) => p.status !== 'open')
      .sort((a, b) => String(b.result && b.result.decidedAt ? b.result.decidedAt : b.deadlineAt).localeCompare(String(a.result && a.result.decidedAt ? a.result.decidedAt : a.deadlineAt)))
      .slice(0, 30)
      .map(pub);
    return {
      settings: { membersAllowed: settings.membersAllowed, defaultDurationHours: settings.defaultDurationHours },
      pending,
      open,
      history,
    };
  }
}
