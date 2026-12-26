// SPDX-License-Identifier: AGPL-3.0-only
import { ROLES } from '../../shared/constants.ts';
import {
    isE2eeOn,
    isRoomClosed,
    isRoomLocked,
    isWaitingRoomOn,
    isWebinarOn,
    liveStreamOf,
    clientRecordingOf,
    meetingTimesOf,
    moderationOf,
    parseRoomMeta,
    serverRecordingOf,
} from '../../shared/room-meta.ts';
import { HttpError } from '../errors.ts';
import { isValidRoom } from '../validation.ts';
import { roleIn } from './admission.ts';
import { isAttendee } from './host/helpers.ts';
import { isServiceParticipant, publishedMedia } from './livekit/gateway.ts';
import { fromSeconds, joinedAtOf } from './livekit/times.ts';
import type { Moderation, RoomMeta } from '../../shared/room-meta.ts';
import type { MeetingChanges } from '../validation.ts';
import type { MeetingControls } from './host/meeting.ts';
import type { ParticipantControls } from './host/participants.ts';
import type { RecordingControls } from './host/recording.ts';
import type { WaitingRoomControls } from './host/waiting-room.ts';
import type { WebinarControls } from './host/webinar.ts';
import type { RoomGateway } from './livekit/gateway.ts';
import type { ParticipantInfo, Room } from './livekit/sdk.ts';
import type { RoomAccess } from './room-access.ts';
import type { Ticket, Tickets } from './tickets.ts';
import type { TicketRole } from '../../shared/constants.ts';

// What the admin API answers (https://docs.mirotalk.com/mirotalk-lk/api/#admin-api). Built field by field: the room
// metadata also holds the hashes of the host key and the room password.
export interface AdminMeeting {
    name: string;
    sid: string;
    participants: number;
    startedAt: string | null;
    // When MAX_MEETING_MINUTES ends it.
    endsAt: string | null;
    // `locked`: it has a password; `closed`: nobody new can join (the lock in the meeting's header).
    locked: boolean;
    closed: boolean;
    waitingRoom: boolean;
    webinar: boolean;
    moderation: Moderation;
    e2ee: boolean;
}

export interface AdminParticipant {
    identity: string;
    name: string;
    role: string | null;
    // A view-only webinar attendee.
    attendee: boolean;
    joinedAt: string | null;
    microphone: boolean;
    camera: boolean;
    screenShare: boolean;
}

export interface AdminRecording {
    id: string;
    method: 'server' | 'client';
    startedAt: string | null;
}

export interface AdminMeetingDetails {
    meeting: AdminMeeting;
    recording: AdminRecording | null;
    streaming: boolean;
    participants: AdminParticipant[];
}

const fromMs = (ms: number): string | null => (ms > 0 ? new Date(ms).toISOString() : null);

function toMeeting(room: Room, meta: RoomMeta): AdminMeeting {
    const { startedAt, endsAt } = meetingTimesOf(meta);
    return {
        name: room.name,
        sid: room.sid,
        participants: room.numParticipants,
        startedAt: fromMs(startedAt) ?? fromSeconds(room.creationTime)?.toISOString() ?? null,
        endsAt: fromMs(endsAt),
        locked: isRoomLocked(meta),
        closed: isRoomClosed(meta),
        waitingRoom: isWaitingRoomOn(meta),
        webinar: isWebinarOn(meta),
        moderation: moderationOf(meta),
        e2ee: isE2eeOn(meta),
    };
}

const toParticipant = (p: ParticipantInfo, meta: RoomMeta): AdminParticipant => ({
    identity: p.identity,
    name: p.name || p.identity,
    role: roleIn(meta, p) || null,
    attendee: isAttendee(p),
    joinedAt: joinedAtOf(p)?.toISOString() ?? null,
    ...publishedMedia(p),
});

function toRecording(meta: RoomMeta, people: readonly ParticipantInfo[]): AdminRecording | null {
    const server = serverRecordingOf(meta);
    if (server) return { id: server.id, method: 'server', startedAt: fromMs(server.at) };
    // Only counts while the person recording is in the meeting (see clientRecordingOf).
    const client = clientRecordingOf(meta);
    if (!client || !people.some((p) => p.identity === client.by)) return null;
    return { id: client.id, method: 'client', startedAt: fromMs(client.at) };
}

// What other servers (an LMS, a CRM...) may do with ADMIN_API_KEY, without being in the meeting: see the running
// meetings, act on them through the same services as their hosts (services/host/), and make join links that say who is
// the host.
export function createAdmin({
    gateway,
    meeting,
    participants,
    recording,
    waitingRoom,
    webinar,
    roomAccess,
    tickets,
}: {
    gateway: Pick<RoomGateway, 'getRoom' | 'listRooms' | 'listParticipants'>;
    meeting: Pick<MeetingControls, 'end' | 'lock' | 'close' | 'moderate'>;
    participants: Pick<ParticipantControls, 'mute' | 'turnOffCamera' | 'remove'>;
    recording: Pick<RecordingControls, 'startServerRecording' | 'stopServerRecording'>;
    waitingRoom: Pick<WaitingRoomControls, 'setEnabled'>;
    webinar: Pick<WebinarControls, 'setWebinar'>;
    roomAccess: Pick<RoomAccess, 'noteLinks'>;
    tickets: Pick<Tickets, 'issue'>;
}) {
    async function runningRoom(name: string): Promise<Room> {
        const room = await gateway.getRoom(name);
        if (!room) throw new HttpError(404, 'meetingNotFound');
        return room;
    }

    return {
        // Other rooms on the same LiveKit server (e.g. the network check's) aren't meetings.
        async listMeetings(): Promise<AdminMeeting[]> {
            const rooms = await gateway.listRooms();
            return rooms
                .filter((room) => isValidRoom(room.name))
                .map((room) => toMeeting(room, parseRoomMeta(room.metadata)));
        },

        async getMeeting(name: string): Promise<AdminMeetingDetails> {
            const room = await runningRoom(name);
            const meta = parseRoomMeta(room.metadata);
            const people = (await gateway.listParticipants(name)).filter((p) => !isServiceParticipant(p));
            return {
                // LiveKit updates its own count every few seconds.
                meeting: { ...toMeeting(room, meta), participants: people.length },
                recording: toRecording(meta, people),
                streaming: Boolean(liveStreamOf(meta)),
                participants: people.map((p) => toParticipant(p, meta)),
            };
        },

        // For a meeting that may not have started yet.
        async joinTicket(name: string, role: TicketRole, maxAgeSec: number): Promise<Ticket> {
            const ticket = tickets.issue(name, role, maxAgeSec);
            await roomAccess.noteLinks(name, Date.parse(ticket.expiresAt));
            return ticket;
        },

        // Returns the meeting with its new settings. Moderation comes before webinar mode and the waiting room:
        // turning those off lets people in, with what the moderation settings allow them.
        async updateMeeting(name: string, changes: MeetingChanges): Promise<AdminMeeting> {
            await runningRoom(name);
            const { password, closed, moderation, webinar: webinarOn, waitingRoom: waitingRoomOn } = changes;
            if (password !== undefined) await meeting.lock(name, password);
            if (closed !== undefined) await meeting.close(name, closed);
            if (moderation) await meeting.moderate(name, moderation);
            if (webinarOn !== undefined) await webinar.setWebinar(name, webinarOn);
            if (waitingRoomOn !== undefined) await waitingRoom.setEnabled(name, waitingRoomOn);
            const room = await runningRoom(name);
            return toMeeting(room, parseRoomMeta(room.metadata));
        },

        async endMeeting(name: string): Promise<void> {
            await runningRoom(name);
            await meeting.end(name);
        },

        // Anyone, hosts included.
        removeParticipant: (name: string, identity: string): Promise<void> =>
            participants.remove(name, identity, ROLES.HOST),
        muteParticipant: (name: string, identity: string): Promise<number> => participants.mute(name, identity),
        turnOffCamera: (name: string, identity: string): Promise<number> => participants.turnOffCamera(name, identity),

        // Everyone in the meeting is told, as when a host records it.
        async startRecording(name: string): Promise<{ egressId: string; active: boolean }> {
            const room = await runningRoom(name);
            if (isE2eeOn(parseRoomMeta(room.metadata))) throw new HttpError(409, 'e2eeOn');
            return recording.startServerRecording(name);
        },

        async stopRecording(name: string) {
            await runningRoom(name);
            return recording.stopServerRecording(name);
        },
    };
}

export type Admin = ReturnType<typeof createAdmin>;
