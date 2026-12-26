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
    parseRoomMeta,
    serverRecordingOf,
} from '../../shared/room-meta.ts';
import { HttpError } from '../errors.ts';
import { isValidRoom } from '../validation.ts';
import { roleIn } from './admission.ts';
import { isAttendee } from './host/helpers.ts';
import { isServiceParticipant, publishedMedia } from './livekit/gateway.ts';
import { fromSeconds, joinedAtOf } from './livekit/times.ts';
import type { RoomMeta } from '../../shared/room-meta.ts';
import type { MeetingControls } from './host/meeting.ts';
import type { ParticipantControls } from './host/participants.ts';
import type { RecordingControls } from './host/recording.ts';
import type { RoomGateway } from './livekit/gateway.ts';
import type { ParticipantInfo, Room } from './livekit/sdk.ts';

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
// meetings, and act on them through the same services as their hosts (services/host/).
export function createAdmin({
    gateway,
    meeting,
    participants,
    recording,
}: {
    gateway: Pick<RoomGateway, 'getRoom' | 'listRooms' | 'listParticipants'>;
    meeting: Pick<MeetingControls, 'end'>;
    participants: Pick<ParticipantControls, 'mute' | 'turnOffCamera' | 'remove'>;
    recording: Pick<RecordingControls, 'startServerRecording' | 'stopServerRecording'>;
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
