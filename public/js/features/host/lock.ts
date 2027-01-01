// SPDX-License-Identifier: AGPL-3.0-only
// The Room access dialog, where hosts and co-hosts set, change or remove the meeting password. The Password tag in the
// header shows it's set. The dialog's switches are in meeting-lock.ts, waiting-room.ts and webinar.ts.
import { PASSWORD_MAX, PASSWORD_MIN } from '../../../../shared/constants.ts';
import { hostAction } from '../../infrastructure/api.ts';
import { els, showError } from '../../common/dom.ts';
import { setI18n, t } from '../../common/i18n.ts';
import { setState, state } from '../../core/state.ts';
import { openModal } from '../../common/ui/focus.ts';
import { toast } from '../../common/ui/toast.ts';
import { errorMessage, guarded } from '../../common/utils.ts';

export function setLocked(locked: boolean): void {
    els.roomPassword.hidden = !locked;
    setState({ locked });
    if (els.lockDialog.open) renderLockDialog();
}

export function closeLockDialog(): void {
    if (els.lockDialog.open) els.lockDialog.close();
}

function renderLockDialog(): void {
    setI18n(els.lockStatus, state.locked ? 'people:lock.statusLocked' : 'people:lock.statusOpen');
    setI18n(els.lockSave, state.locked ? 'people:lock.change' : 'people:lock.set');
    els.lockRemove.hidden = !state.locked;
}

function openLockDialog(): void {
    if (!state.isModerator) return;
    els.lockInput.value = '';
    showError(els.lockError, '');
    renderLockDialog();
    openModal(els.lockDialog, { focus: els.lockInput });
}

function saveLock(password: string): Promise<void> {
    return guarded('lock', async () => {
        showError(els.lockError, '');
        els.lockSave.disabled = true;
        els.lockRemove.disabled = true;
        try {
            const { locked } = await hostAction(state.token, 'lock', { password });
            setLocked(locked);
            els.lockDialog.close();
            toast(t(locked ? 'people:lock.locked' : 'people:lock.unlocked'));
        } catch (err) {
            showError(els.lockError, errorMessage(err));
        } finally {
            els.lockSave.disabled = false;
            els.lockRemove.disabled = false;
        }
    });
}

export function initLock(): void {
    els.lockInput.minLength = PASSWORD_MIN;
    els.lockInput.maxLength = PASSWORD_MAX;
    setI18n(els.lockInput, '[placeholder]people:lock.placeholder', { min: PASSWORD_MIN, max: PASSWORD_MAX });
    els.btnLock.addEventListener('click', openLockDialog);
    els.lockClose.addEventListener('click', () => els.lockDialog.close());
    els.lockRemove.addEventListener('click', () => void saveLock(''));
    els.lockForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const password = els.lockInput.value;
        if (password.length < PASSWORD_MIN) {
            showError(els.lockError, t('people:lock.tooShort', { min: PASSWORD_MIN }));
            return els.lockInput.focus();
        }
        void saveLock(password);
    });
}
