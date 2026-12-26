// SPDX-License-Identifier: AGPL-3.0-only
// The ticket of a join link made with the admin API (`#ticket=...`): it says whether you join as host or guest (see
// src/services/tickets.ts). It's in the fragment, which browsers don't send along with the page's address.

const params = (hash: string) => new URLSearchParams(hash.replace(/^#/, ''));

export const ticketOf = (hash: string): string => params(hash).get('ticket') ?? '';

// The fragment without the ticket (an end-to-end encryption key stays), or ''.
export function withoutTicket(hash: string): string {
    const rest = params(hash);
    rest.delete('ticket');
    return rest.size ? `#${rest.toString()}` : '';
}
