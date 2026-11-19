import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ notify: vi.fn(async (_payload: Record<string, unknown>) => undefined) }));

vi.mock('@/lib/db', async () => {
  const { getMemoryDb } = await import('@/lib/memoryDb');
  return {
    getProspectsCollection: async () => getMemoryDb().collection('prospects'),
    getInboundRepliesCollection: async () => getMemoryDb().collection('inbound_replies'),
  };
});

vi.mock('@/services/notificationService', () => ({
  notificationService: { notify: mocks.notify },
}));

import { inboundReplyService } from '@/services/inboundReplyService';
import { getMemoryDb } from '@/lib/memoryDb';

const db = () =>
  getMemoryDb() as unknown as {
    collection: (name: string) => {
      insertOne: (d: Record<string, unknown>) => Promise<unknown>;
      findOne: (f: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
      find: (f: Record<string, unknown>) => { toArray: () => Promise<Record<string, unknown>[]> };
      deleteMany: (f: Record<string, unknown>) => Promise<unknown>;
    };
  };

const prospects = () => db().collection('prospects');
const repliesCol = () => db().collection('inbound_replies');

beforeEach(async () => {
  mocks.notify.mockReset();
  await prospects().deleteMany({});
  await repliesCol().deleteMany({});
});

describe('inboundReplyService.record', () => {
  it('matches a reply by sender email, rings the bell, and stops follow-ups', async () => {
    await prospects().insertOne({
      id: 'p-1',
      businessId: 'b-1',
      contactEmail: 'Owner@Acme.com',
      outreachState: 'INITIAL_SENT',
      pipelineStatus: 'NEW',
      nextFollowUpAt: '2026-11-20',
      businessSnapshot: { name: 'Acme Roofing' },
    });

    const result = await inboundReplyService.record({
      from: 'Owner <owner@acme.com>',
      subject: 'Re: your audit',
      body: 'Interested — call me on Monday.',
    });

    expect(result.stored).toBe(true);
    expect(result.matched).toBe(true);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0][0]).toMatchObject({ type: 'REPLY_RECEIVED', businessId: 'b-1' });

    const stored = await repliesCol().find({}).toArray();
    expect(stored).toHaveLength(1);
    expect(stored[0].prospectId).toBe('p-1');
    expect(stored[0].fromEmail).toBe('owner@acme.com');

    const prospect = await prospects().findOne({ id: 'p-1' });
    expect(prospect?.nextFollowUpAt).toBeNull();
  });

  it('matches by plus-address when the recipient carries the prospect id', async () => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    await prospects().insertOne({
      id,
      businessId: 'b-2',
      contactEmail: null,
      outreachState: 'INITIAL_SENT',
      pipelineStatus: 'NEW',
      businessSnapshot: { name: 'Plus Addressed Co' },
    });

    const result = await inboundReplyService.record({
      from: 'someone@elsewhere.com',
      to: `reply+${id}@reply.getnextcall.com`,
      subject: 'Re: audit',
      body: 'Sounds good',
    });

    expect(result.matched).toBe(true);
    const stored = await repliesCol().find({}).toArray();
    expect(stored[0].prospectId).toBe(id);
  });

  it('stores unknown senders unmatched and never notifies', async () => {
    const result = await inboundReplyService.record({
      from: 'stranger@nowhere.com',
      subject: 'Hello?',
      body: 'Who are you',
    });

    expect(result.stored).toBe(true);
    expect(result.matched).toBe(false);
    expect(mocks.notify).not.toHaveBeenCalled();
    const stored = await repliesCol().find({}).toArray();
    expect(stored).toHaveLength(1);
    expect(stored[0].prospectId).toBeNull();
  });
});
