// SPDX-License-Identifier: AGPL-3.0-only
import { CAPTIONS_ATTRIBUTE, CAPTIONS_STOP_TOPIC } from '../../shared/constants.ts';
import { HttpError, isNotFound, livekitError } from '../errors.ts';
import { createLogger } from '../logger.ts';
import { createKeyedLock } from './rooms.ts';
import { sleep } from '../util.ts';
import { PARTICIPANT_KINDS } from './livekit/gateway.ts';
import type { RoomGateway } from './livekit/gateway.ts';
import type { DispatchService } from './livekit/clients.ts';
import type { ParticipantInfo } from './livekit/sdk.ts';
import type { KeyedLock } from './rooms.ts';
import type { Logger } from '../logger.ts';
import type { Config } from '../config.ts';

// CAPTIONS_* settings, plus timings tests shorten. `transcriptWebhook`: the agent sends the meeting's transcript
// (and summary) back to the app for the transcript.ready webhook.
export type CaptionsSettings = Pick<Config['captions'], 'agentName'> & {
    transcriptWebhook?: boolean;
    pollMs?: number;
    startTimeoutMs?: number;
    redispatchMs?: number;
    stopTimeoutMs?: number;
};

// What the app tells the agent it dispatches (agent/main.py reads it from the job's metadata).
export interface CaptionsJobMetadata {
    transcriptWebhook: boolean;
}

type AgentDispatch = Awaited<ReturnType<DispatchService['listDispatch']>>[number];

const isAgent = (p: Pick<ParticipantInfo, 'kind'>): boolean => p.kind === PARTICIPANT_KINDS.AGENT;
const isCaptioner = (p: Pick<ParticipantInfo, 'kind' | 'attributes'>): boolean =>
    isAgent(p) && Boolean(p.attributes?.[CAPTIONS_ATTRIBUTE]);

const UNAVAILABLE = 'captionsUnavailable';

// A dispatch no worker took. LiveKit offers a dispatched job to the workers once; one that turns it down
// (e.g. busy, or just finishing a job in this room) leaves it pending forever.
const unassigned = (d: AgentDispatch): boolean => !d.state?.jobs?.length;

const agentsOf = (d: AgentDispatch): string[] =>
    (d.state?.jobs ?? []).map((job) => job.state?.participantIdentity ?? '').filter(Boolean);

// Live captions through a LiveKit Agents worker that registered as `agentName` (agent/main.py).
// Turning captions on dispatches the agent to the room; it's on once the agent is in the room. Turning them off
// asks the agent to stop: it summarizes the meeting and leaves on its own (deleting its dispatch would end its job
// at once), so an agent that doesn't answer is removed.
export function createCaptions({
    dispatchClient,
    gateway,
    captions,
    lock = createKeyedLock(),
    logger: log = createLogger('captions'),
}: {
    dispatchClient: DispatchService;
    gateway: Pick<RoomGateway, 'listParticipants' | 'removeParticipant' | 'notifyParticipant'>;
    captions: CaptionsSettings;
    lock?: KeyedLock;
    logger?: Logger;
}) {
    const withRoomLock = lock;
    const { agentName } = captions;
    const pollMs = captions.pollMs ?? 500;
    const startTimeoutMs = captions.startTimeoutMs ?? 20_000;
    const redispatchMs = captions.redispatchMs ?? 5000;
    const stopTimeoutMs = captions.stopTimeoutMs ?? 5000;
    const metadata: CaptionsJobMetadata = { transcriptWebhook: Boolean(captions.transcriptWebhook) };

    async function call<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (err) {
            throw livekitError(err, 'meetingNotFound');
        }
    }

    const captioners = async (room: string) => (await gateway.listParticipants(room)).filter(isCaptioner);
    const dispatches = async (room: string) =>
        (await call(() => dispatchClient.listDispatch(room))).filter((d) => d.agentName === agentName);
    const removeDispatch = (d: AgentDispatch, room: string) => call(() => dispatchClient.deleteDispatch(d.id, room));
    // Dispatches whose agent isn't in the room (any more): one that is may still be writing its summary.
    const removeLeftoverDispatches = async (room: string) => {
        const inRoom = new Set((await gateway.listParticipants(room)).filter(isAgent).map((p) => p.identity));
        for (const d of await dispatches(room)) {
            if (!agentsOf(d).some((identity) => inRoom.has(identity))) await removeDispatch(d, room);
        }
    };
    const dispatch = (room: string) =>
        call(() => dispatchClient.createDispatch(room, agentName, { metadata: JSON.stringify(metadata) }));

    // Dispatches again while no worker has taken the job. A job that was taken is waited for: its agent may
    // still be starting.
    async function waitForCaptioner(room: string, first: AgentDispatch): Promise<boolean> {
        const deadline = Date.now() + startTimeoutMs;
        let current = first;
        let dispatchedAt = Date.now();
        for (;;) {
            if ((await captioners(room)).length) return true;
            if (Date.now() >= deadline) return false;
            if (Date.now() - dispatchedAt >= redispatchMs) {
                const latest = (await dispatches(room)).find((d) => d.id === current.id);
                if (!latest || unassigned(latest)) {
                    if (latest) await removeDispatch(latest, room);
                    current = await dispatch(room);
                    dispatchedAt = Date.now();
                }
            }
            await sleep(pollMs);
        }
    }

    async function waitUntilStopped(room: string): Promise<boolean> {
        const deadline = Date.now() + stopTimeoutMs;
        for (;;) {
            if (!(await captioners(room)).length) return true;
            if (Date.now() >= deadline) return false;
            await sleep(pollMs);
        }
    }

    return {
        // Resolves once the agent is in the room, so captions aren't shown as on while no worker took the job.
        start: (room: string): Promise<{ active: boolean }> =>
            withRoomLock(room, async () => {
                if ((await captioners(room)).length) throw new HttpError(409, 'captionsAlreadyOn');
                // Left over from a start that timed out, or from an agent that has left.
                await removeLeftoverDispatches(room);
                if (await waitForCaptioner(room, await dispatch(room))) return { active: true };
                log.error('No captions agent joined the room', {
                    room,
                    agentName,
                    hint: 'start the captions agent (docker compose --profile captions) with the same CAPTIONS_AGENT_NAME',
                });
                await removeLeftoverDispatches(room).catch(() => {});
                throw new HttpError(503, UNAVAILABLE);
            }),

        // The agent clears its captions attribute as soon as it stops, and leaves once its summary is posted.
        stop: (room: string): Promise<{ active: boolean }> =>
            withRoomLock(room, async () => {
                const agents = await captioners(room);
                if (!agents.length) {
                    await removeLeftoverDispatches(room);
                    throw new HttpError(409, 'captionsNotOn');
                }
                await gateway.notifyParticipant(
                    room,
                    agents.map((p) => p.identity),
                    CAPTIONS_STOP_TOPIC,
                    {},
                );
                if (await waitUntilStopped(room)) return { active: false };
                // An agent that didn't answer (e.g. an older version) is removed, without a summary in chat.
                await Promise.all(
                    (await captioners(room)).map((p) =>
                        gateway.removeParticipant(room, p.identity).catch((err: unknown) => {
                            if (!isNotFound(err)) throw err;
                        }),
                    ),
                );
                await removeLeftoverDispatches(room);
                return { active: false };
            }),
    };
}

export type Captions = ReturnType<typeof createCaptions>;
