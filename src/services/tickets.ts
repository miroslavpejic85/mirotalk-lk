// SPDX-License-Identifier: AGPL-3.0-only
import { HttpError } from '../errors.ts';
import { createSigner } from './host-auth.ts';
import type { TicketRole } from '../../shared/constants.ts';

export interface Ticket {
    ticket: string;
    expiresAt: string;
}

// Tickets are what join links from the admin API carry (`#ticket=...`): signed, for one meeting name, one role and a
// limited time. They aren't stored, so a link works until it expires, or until ADMIN_API_KEY (or the LiveKit secret)
// changes. Without ADMIN_API_KEY there are none, and any ticket is refused rather than ignored: ignoring a guest's
// would let them start the meeting as its host.
export function createTickets({ apiKey, apiSecret }: { apiKey: string; apiSecret: string }) {
    // Both secrets, so neither can be guessed offline from a link on its own.
    const signer = createSigner<{ room: string; role: TicketRole }>(`${apiSecret}:${apiKey}`, 'mirotalk-lk ticket');

    return {
        issue(room: string, role: TicketRole, maxAgeSec: number): Ticket {
            const expiresAt = new Date(Date.now() + maxAgeSec * 1000).toISOString();
            return { ticket: signer.seal({ room, role }, maxAgeSec), expiresAt };
        },

        // The role `ticket` gives in `room`; throws if it's for another meeting, forged or expired.
        roleFor(ticket: string, room: string): TicketRole {
            const opened = apiKey ? signer.open(ticket) : null;
            if (opened?.room !== room) throw new HttpError(403, 'ticketInvalid');
            return opened.role;
        },
    };
}

export type Tickets = ReturnType<typeof createTickets>;
