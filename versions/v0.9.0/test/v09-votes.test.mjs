import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempHome, removeDir } from './helpers.mjs';
import { TeamStore } from '../src/team.mjs';
import { VoteStore } from '../src/vote-store.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'f'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

const HOUR = 3600_000;

function setup(clockRef) {
  const home = makeTempHome('byokdock-votes-');
  const store = new TeamStore({ home, deviceName: 'Владелец', now: () => clockRef.t });
  store.createTeam({ label: 'команда', name: 'Дом' });
  const owner = store.getIdentity().deviceId;
  const main = fakeDevice('Основной');
  const member = fakeDevice('Участник');
  store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
  store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });
  const applied = [];
  let failApply = false;
  const votes = new VoteStore({ home, teamStore: store, now: () => clockRef.t });
  votes.setDeletionHandler((proposal) => {
    if (failApply) throw Object.assign(new Error('vault locked'), { code: 'SYNC_NEEDS_PASSWORD' });
    applied.push({ keyKind: proposal.keyKind, keyId: proposal.keyId, voteId: proposal.id });
    return true;
  });
  return {
    home, store, votes, owner, main, member, applied,
    setFailApply: (value) => { failApply = value; },
  };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err && err.code === code);
}

test('v0.9 votes: начать может участник; голосуют владелец и основные; skip не учитывается; Да>Нет удаляет', () => {
  const clock = { t: 1_700_000_000_000 };
  const s = setup(clock);
  try {
    const proposal = s.votes.startProposal({
      keyKind: 'provider', keyId: 'openai', keyLabel: 'OpenAI', actorId: s.member.deviceId,
    });
    assert.equal(proposal.status, 'open');
    assert.deepEqual(proposal.eligible.sort(), [s.owner, s.main.deviceId].sort());
    assert.equal(proposal.deadlineKind, 'duration');
    assert.equal(proposal.durationHours, 24);
    assert.equal(Date.parse(proposal.deadlineAt) - clock.t, 24 * HOUR);
    assert.equal(s.votes.publicState({ deviceId: s.owner }).pending.length, 1);
    assert.equal(s.votes.publicState({ deviceId: s.main.deviceId }).pending.length, 1);
    assert.equal(s.votes.publicState({ deviceId: s.member.deviceId }).pending.length, 0);

    // Участник не голосует (по умолчанию).
    expectCode(() => s.votes.vote({ proposalId: proposal.id, choice: 'yes', actorId: s.member.deviceId }), 'VOTE_NOT_ELIGIBLE');
    // Владелец «Да», основной «Пропустить» → все проголосовали → Да > Нет (1 > 0), удаляем.
    const v1 = s.votes.vote({ proposalId: proposal.id, choice: 'yes', actorId: s.owner });
    assert.equal(v1.status, 'open');
    const v2 = s.votes.vote({ proposalId: proposal.id, choice: 'skip', actorId: s.main.deviceId });
    assert.equal(v2.status, 'passed');
    assert.equal(v2.result.yes, 1);
    assert.equal(v2.result.no, 0);
    assert.equal(v2.result.skip, 1);
    assert.equal(v2.result.absent, 0);
    assert.equal(v2.result.reason, 'all-voted');
    assert.equal(v2.applied, true);
    assert.equal(s.applied.length, 1);
    assert.deepEqual(s.applied[0], { keyKind: 'provider', keyId: 'openai', voteId: proposal.id });
    assert.equal(s.votes.isPassed(proposal.id, { keyKind: 'provider', keyId: 'openai' }), true);
    assert.equal(s.votes.isPassed(proposal.id, { keyKind: 'provider', keyId: 'other' }), false);

    // Один «Да» при всех пропустивших/не голосовавших — тоже удаление (после срока).
    const prop2 = s.votes.startProposal({ keyKind: 'byok', keyId: 'key_0123456789abcdef', actorId: s.owner });
    s.votes.vote({ proposalId: prop2.id, choice: 'yes', actorId: s.main.deviceId });
    // Не все проголосовали, срок не вышел — ещё open.
    assert.equal(s.votes.publicProposal(prop2.id).status, 'open');
    clock.t += 24 * HOUR;
    const swept = s.votes.sweep();
    assert.equal(swept.length, 1);
    assert.equal(swept[0].status, 'passed');
    assert.equal(swept[0].result.reason, 'deadline');
    assert.equal(s.applied.length, 2);
  } finally {
    removeDir(s.home);
  }
});

test('v0.9 votes: равенство/нет большинства оставляет ключ; skip и не голосовавшие не считаются', () => {
  const clock = { t: 1_700_000_000_000 };
  const s = setup(clock);
  try {
    // Равенство 1:1 → ключ остаётся.
    const tie = s.votes.startProposal({ keyKind: 'provider', keyId: 'alias1', actorId: s.owner });
    s.votes.vote({ proposalId: tie.id, choice: 'yes', actorId: s.owner });
    const res = s.votes.vote({ proposalId: tie.id, choice: 'no', actorId: s.main.deviceId });
    assert.equal(res.status, 'rejected');
    assert.equal(res.result.passed, false);
    assert.equal(res.applied, false);
    assert.equal(s.applied.length, 0);

    // Все пропустили → нет большинства → rejected.
    const skip = s.votes.startProposal({ keyKind: 'provider', keyId: 'alias2', actorId: s.owner });
    s.votes.vote({ proposalId: skip.id, choice: 'skip', actorId: s.owner });
    const skipRes = s.votes.vote({ proposalId: skip.id, choice: 'skip', actorId: s.main.deviceId });
    assert.equal(skipRes.status, 'rejected');
    assert.equal(skipRes.result.yes, 0);
    assert.equal(skipRes.result.no, 0);
    assert.equal(skipRes.result.skip, 2);
    assert.equal(s.applied.length, 0);

    // «Нет» у владельца, основной не голосовал → по сроку 0 Да > 1 Нет? нет → rejected.
    const noAbsent = s.votes.startProposal({ keyKind: 'provider', keyId: 'alias3', actorId: s.owner });
    s.votes.vote({ proposalId: noAbsent.id, choice: 'no', actorId: s.owner });
    clock.t += 25 * HOUR;
    const noRes = s.votes.sweep()[0];
    assert.equal(noRes.status, 'rejected');
    assert.equal(noRes.result.absent, 1);
    assert.equal(noRes.result.yes, 0);
    assert.equal(noRes.result.no, 1);

    // «Да» у владельца, основной отсутствует → Да > Нет → passed по сроку.
    const yesAbsent = s.votes.startProposal({ keyKind: 'byok', keyId: 'key_aaaaaaaaaaaaaaaa', actorId: s.owner });
    s.votes.vote({ proposalId: yesAbsent.id, choice: 'yes', actorId: s.owner });
    clock.t += 24 * HOUR;
    const yesRes = s.votes.sweep()[0];
    assert.equal(yesRes.status, 'passed');
    assert.equal(yesRes.result.absent, 1);
    assert.equal(yesRes.result.yes, 1);
    assert.equal(s.applied.length, 1);
  } finally {
    removeDir(s.home);
  }
});

test('v0.9 votes: настройка «участвуют участники» и право vote.participate', () => {
  const clock = { t: 1_700_000_000_000 };
  const s = setup(clock);
  try {
    // Включаем участие участников (owner или team.manage).
    expectCode(() => s.store.updateVoteSettings({ membersAllowed: true, actorId: s.member.deviceId }), 'TEAM_FORBIDDEN');
    s.store.updateVoteSettings({ membersAllowed: true, actorId: s.owner });
    const p1 = s.votes.startProposal({ keyKind: 'provider', keyId: 'a1', actorId: s.owner });
    assert.equal(p1.eligible.includes(s.member.deviceId), true);
    assert.equal(p1.eligibleCount, 3);
    s.votes.vote({ proposalId: p1.id, choice: 'yes', actorId: s.owner });
    s.votes.vote({ proposalId: p1.id, choice: 'no', actorId: s.main.deviceId });
    const tie = s.votes.vote({ proposalId: p1.id, choice: 'skip', actorId: s.member.deviceId });
    assert.equal(tie.status, 'rejected');
    assert.equal(tie.result.skip, 1);
    assert.equal(tie.result.yes, 1);
    assert.equal(tie.result.no, 1);

    // Участник «Нет» при «Да» владельца и пропуске основного → 1:1 → rejected.
    const p2 = s.votes.startProposal({ keyKind: 'provider', keyId: 'a2', actorId: s.owner });
    s.votes.vote({ proposalId: p2.id, choice: 'yes', actorId: s.owner });
    s.votes.vote({ proposalId: p2.id, choice: 'skip', actorId: s.main.deviceId });
    const r2 = s.votes.vote({ proposalId: p2.id, choice: 'no', actorId: s.member.deviceId });
    assert.equal(r2.status, 'rejected');
    assert.equal(r2.result.yes, 1);
    assert.equal(r2.result.no, 1);

    // Участник пропустил → 1 Да > 0 Нет → passed.
    const p3 = s.votes.startProposal({ keyKind: 'provider', keyId: 'a3', actorId: s.owner });
    s.votes.vote({ proposalId: p3.id, choice: 'yes', actorId: s.owner });
    s.votes.vote({ proposalId: p3.id, choice: 'skip', actorId: s.main.deviceId });
    const r3 = s.votes.vote({ proposalId: p3.id, choice: 'skip', actorId: s.member.deviceId });
    assert.equal(r3.status, 'passed');

    // Выключаем участников, но выдаём vote.participate участнику — он всё равно голосует.
    s.store.updateVoteSettings({ membersAllowed: false, actorId: s.owner });
    s.store.setPermission({ deviceId: s.member.deviceId, permission: 'vote.participate', enabled: true, actorId: s.owner });
    const p4 = s.votes.startProposal({ keyKind: 'provider', keyId: 'a4', actorId: s.owner });
    assert.equal(p4.eligible.includes(s.member.deviceId), true);
    const p4v = s.votes.vote({ proposalId: p4.id, choice: 'no', actorId: s.member.deviceId });
    assert.equal(p4v.myVote, 'no');
    // Участник может и начать голосование (это разрешено всегда).
    const p5 = s.votes.startProposal({ keyKind: 'byok', keyId: 'key_bbbbbbbbbbbbbbbb', actorId: s.member.deviceId });
    assert.equal(p5.initiatedBy, s.member.deviceId);
    assert.equal(p5.initiatedByName, 'Участник');
  } finally {
    removeDir(s.home);
  }
});

test('v0.9 votes: таймер, дата/время любой длительности, досрочное завершение, повторный голос', () => {
  const clock = { t: 1_700_000_000_000 };
  const s = setup(clock);
  try {
    // Своя длительность (2 часа) и дата/время через 100 лет.
    const short = s.votes.startProposal({ keyKind: 'provider', keyId: 'short', durationHours: 2, actorId: s.owner });
    assert.equal(short.durationHours, 2);
    const far = new Date(clock.t + 100 * 365 * 24 * HOUR).toISOString();
    const long = s.votes.startProposal({ keyKind: 'provider', keyId: 'long', deadlineKind: 'datetime', deadlineAt: far, actorId: s.owner });
    assert.equal(long.deadlineKind, 'datetime');
    assert.equal(Date.parse(long.deadlineAt), Date.parse(far));
    // Дата в прошлом и нулевая длительность отклоняются.
    expectCode(() => s.votes.startProposal({ keyKind: 'provider', keyId: 'x', deadlineKind: 'datetime', deadlineAt: new Date(clock.t - 1000).toISOString(), actorId: s.owner }), 'VOTE_BAD_DEADLINE');
    expectCode(() => s.votes.startProposal({ keyKind: 'provider', keyId: 'y', durationHours: 0, actorId: s.owner }), 'VOTE_BAD_DEADLINE');
    // Повторное открытое голосование для того же ключа — ошибка.
    expectCode(() => s.votes.startProposal({ keyKind: 'provider', keyId: 'short', actorId: s.owner }), 'VOTE_ALREADY_OPEN');

    clock.t += HOUR;
    assert.equal(s.votes.sweep().length, 0);
    clock.t += HOUR;
    const done = s.votes.sweep();
    assert.equal(done.length, 1);
    assert.equal(done[0].status, 'rejected');
    assert.equal(done[0].result.reason, 'deadline');

    // Повторный голос тем же выбором идемпотентен, другим — отклоняется.
    const p = s.votes.startProposal({ keyKind: 'provider', keyId: 'repeat', actorId: s.owner });
    const first = s.votes.vote({ proposalId: p.id, choice: 'yes', actorId: s.owner });
    assert.equal(first.votes.yes, 1);
    const repeat = s.votes.vote({ proposalId: p.id, choice: 'yes', actorId: s.owner });
    assert.equal(repeat.votes.yes, 1);
    assert.equal(repeat.votes.voted, 1);
    expectCode(() => s.votes.vote({ proposalId: p.id, choice: 'no', actorId: s.owner }), 'VOTE_ALREADY_VOTED');
    expectCode(() => s.votes.vote({ proposalId: p.id, choice: 'maybe', actorId: s.main.deviceId }), 'VOTE_BAD_CHOICE');
    // После закрытия повтор того же голоса возвращает состояние, новый голос — VOTE_CLOSED.
    const closed = s.votes.vote({ proposalId: p.id, choice: 'skip', actorId: s.main.deviceId });
    assert.equal(closed.status, 'passed');
    expectCode(() => s.votes.vote({ proposalId: p.id, choice: 'yes', actorId: s.main.deviceId }), 'VOTE_CLOSED');
    // Просроченный голос: попытка голосовать после срока → голосование закрывается, VOTE_CLOSED.
    const late = s.votes.startProposal({ keyKind: 'provider', keyId: 'late', durationHours: 1, actorId: s.owner });
    clock.t += 2 * HOUR;
    expectCode(() => s.votes.vote({ proposalId: late.id, choice: 'yes', actorId: s.main.deviceId }), 'VOTE_CLOSED');
    assert.equal(s.votes.publicProposal(late.id).status, 'rejected');

    // Отозванное устройство не может голосовать.
    const p6 = s.votes.startProposal({ keyKind: 'provider', keyId: 'p6', actorId: s.owner });
    s.store.revokeDevice({ deviceId: s.main.deviceId, actorId: s.owner });
    expectCode(() => s.votes.vote({ proposalId: p6.id, choice: 'yes', actorId: s.main.deviceId }), 'VOTE_REVOKED');
    // Отозванный участник не может начать голосование.
    expectCode(() => s.votes.startProposal({ keyKind: 'provider', keyId: 'p7', actorId: s.main.deviceId }), 'VOTE_REVOKED');
  } finally {
    removeDir(s.home);
  }
});

test('v0.9 votes: офлайн-доставка голосования и голоса (sync), удаление только после passed', () => {
  const clock = { t: 1_700_000_000_000 };
  const ownerRef = { t: clock.t };
  const sA = setup(ownerRef);
  const homeB = makeTempHome('byokdock-votes-b-');
  try {
    const teamRef = { t: clock.t };
    const storeB = new TeamStore({ home: homeB, deviceName: 'B', now: () => teamRef.t });
    const team = sA.store.getTeam();
    const ownerInfo = sA.store.publicDevice();
    storeB.acceptPairing({
      teamInfo: { id: team.id, label: team.label, name: team.name, ownerDeviceId: team.ownerDeviceId, createdAt: team.createdAt },
      main: { ...ownerInfo, platform: ownerInfo.platform },
      ownRole: 'main',
    });
    // B — реальное основное устройство в команде A; фиктивное основное отзываем.
    sA.store.addPairedDevice({ device: storeB.publicDevice(), role: 'main', pin: 'e'.repeat(64), address: { host: '127.0.0.1', port: 8788 } });
    sA.store.revokeDevice({ deviceId: sA.main.deviceId, actorId: sA.owner });
    const appliedB = [];
    const votesB = new VoteStore({ home: homeB, teamStore: storeB, now: () => clock.t });
    votesB.setDeletionHandler((p) => { appliedB.push(p.id); return true; });

    // A начинает голосование за BYOK-ключ; B офлайн (получит снимок позже).
    const proposal = sA.votes.startProposal({ keyKind: 'byok', keyId: 'key_cccccccccccccccc', keyLabel: 'Общий', actorId: sA.owner });
    // B получает снимок при открытии приложения.
    votesB.applySync(sA.votes.buildSyncPayload(), { actorId: sA.owner });
    const pendingB = votesB.publicState({ deviceId: storeB.ensureIdentity().deviceId });
    assert.equal(pendingB.pending.length, 1);
    assert.equal(pendingB.pending[0].id, proposal.id);
    assert.equal(pendingB.pending[0].keyLabel, 'Общий');
    assert.equal(pendingB.pending[0].canVote, true);

    // B голосует офлайн.
    const bVote = votesB.vote({ proposalId: proposal.id, choice: 'yes', actorId: storeB.ensureIdentity().deviceId });
    assert.equal(bVote.votes.yes, 1);
    assert.equal(bVote.status, 'open');
    // A голосует «Нет» → 1:1 равенство → ключ остаётся.
    const aNo = sA.votes.vote({ proposalId: proposal.id, choice: 'no', actorId: sA.owner });
    assert.equal(aNo.status, 'open');
    // Голос B доходит до A (sync); теперь оба голоса → 1:1 → rejected.
    sA.votes.applySync(votesB.buildSyncPayload(), { actorId: storeB.ensureIdentity().deviceId });
    const decidedA = sA.votes.publicProposal(proposal.id);
    assert.equal(decidedA.status, 'rejected');
    assert.equal(decidedA.result.yes, 1);
    assert.equal(decidedA.result.no, 1);
    assert.equal(sA.applied.length, 0);
    assert.equal(appliedB.length, 0);

    // Второе голосование: B «Да», A «Да» → passed и удаление на обоих.
    const p2 = sA.votes.startProposal({ keyKind: 'byok', keyId: 'key_dddddddddddddddd', actorId: sA.member.deviceId });
    votesB.applySync(sA.votes.buildSyncPayload(), { actorId: sA.owner });
    votesB.vote({ proposalId: p2.id, choice: 'yes', actorId: storeB.ensureIdentity().deviceId });
    sA.votes.applySync(votesB.buildSyncPayload(), { actorId: storeB.ensureIdentity().deviceId });
    assert.equal(sA.votes.publicProposal(p2.id).votes.yes, 1);
    const final = sA.votes.vote({ proposalId: p2.id, choice: 'yes', actorId: sA.owner });
    assert.equal(final.status, 'passed');
    assert.equal(sA.applied.length, 1);
    // B получает итог и применяет удаление.
    votesB.applySync(sA.votes.buildSyncPayload(), { actorId: sA.owner });
    assert.equal(votesB.isPassed(p2.id, { keyKind: 'byok', keyId: 'key_dddddddddddddddd' }), true);
    assert.equal(appliedB.length, 1);
    // Повторное применение снимка не дублирует удаление.
    votesB.applySync(sA.votes.buildSyncPayload(), { actorId: sA.owner });
    assert.equal(appliedB.length, 1);
  } finally {
    removeDir(sA.home);
    removeDir(homeB);
  }
});

function mapBToTeam(ownerStore) {
  // helper для читаемости: добавляем запись-заглушку не требуется — B уже принят в команду
}

test('v0.9 votes: ошибка применения удаления — отложенная попытка (sweep), статус passed с applyError', () => {
  const clock = { t: 1_700_000_000_000 };
  const s = setup(clock);
  try {
    s.setFailApply(true);
    const p = s.votes.startProposal({ keyKind: 'provider', keyId: 'locked', actorId: s.owner });
    s.votes.vote({ proposalId: p.id, choice: 'skip', actorId: s.main.deviceId });
    const res = s.votes.vote({ proposalId: p.id, choice: 'yes', actorId: s.owner });
    assert.equal(res.status, 'passed');
    assert.equal(res.applied, false);
    assert.equal(res.applyError, 'SYNC_NEEDS_PASSWORD');
    assert.equal(s.votes.isPassed(p.id), true);
    s.setFailApply(false);
    const retried = s.votes.sweep();
    assert.equal(retried.length, 1);
    assert.equal(retried[0].applied, true);
    assert.equal(s.applied.length, 1);
    // Повторный sweep не применяет удаление второй раз.
    s.votes.sweep();
    assert.equal(s.applied.length, 1);
  } finally {
    removeDir(s.home);
  }
});
