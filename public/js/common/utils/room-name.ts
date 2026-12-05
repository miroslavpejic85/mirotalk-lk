// SPDX-License-Identifier: AGPL-3.0-only
// Suggested names for new meetings.

export function randomRoom(): string {
    const adjectives = ['bright', 'calm', 'swift', 'bold', 'quiet', 'happy', 'clever', 'sunny', 'brave', 'cosmic'];
    const nouns = ['falcon', 'river', 'maple', 'comet', 'harbor', 'meadow', 'otter', 'summit', 'canyon', 'lotus'];
    const rnd = new Uint32Array(3);
    crypto.getRandomValues(rnd);
    return `${adjectives[rnd[0] % adjectives.length]}-${nouns[rnd[1] % nouns.length]}-${(rnd[2] % 9000) + 1000}`;
}
