// SPDX-License-Identifier: AGPL-3.0-only
// Someone's avatar: their initials on their colour, with their picture on top when they have one (signed-in hosts,
// see pictureOf). The initials stay underneath, so they show while it loads and if it can't be loaded. The colour
// comes from the name (unique in a meeting), so it's the same in the lobby, which has no identity yet, as on the tile.
import { colorFor, initials } from '../utils.ts';

// Pictures that didn't load (removed, or blocked on this network): not asked for again in this meeting.
const failed = new Set<string>();

// Shows `name`'s initials, on its colour, and `picture` in `el`. Rows and tiles are rendered again on every change,
// so it only touches the element when the initials or the picture change (the picture doesn't reload or flicker).
export function renderAvatar(el: HTMLElement, name: string, picture = ''): void {
    el.style.setProperty('--avatar-bg', colorFor(name));
    const text = initials(name);
    const shown = picture && !failed.has(picture) ? picture : '';
    if (el.dataset.initials === text && (el.dataset.picture ?? '') === shown) return;
    el.dataset.initials = text;
    el.dataset.picture = shown;
    el.textContent = text;
    el.classList.toggle('has-picture', Boolean(shown));
    if (!shown) return;
    // The picture-in-picture window has its own document.
    const img = el.ownerDocument.createElement('img');
    img.className = 'avatar-picture';
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    // Some providers (e.g. Google's) refuse pictures requested from other sites.
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
        failed.add(shown);
        // Rendered again meanwhile: this picture is no longer shown.
        if (img.parentNode !== el) return;
        img.remove();
        el.classList.remove('has-picture');
        el.dataset.picture = '';
    });
    img.src = shown;
    el.append(img);
}

// Your avatar where your camera would be (lobby and settings previews), as the others see it with your camera off.
// Hidden until you have a name.
export function renderOwnAvatar(el: HTMLElement, name: string, picture = ''): void {
    el.hidden = !name;
    renderAvatar(el, name, picture);
}
