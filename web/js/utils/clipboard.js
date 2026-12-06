/**
 * Clipboard Utility
 * Handles copying with auto-clear for sensitive data
 */

const Clipboard = {
    // Timeout handle for clearing
    _clearTimeout: null,

    // Sensitive text we copied and still owe a clear for (null = nothing pending)
    _pendingText: null,

    // Focus/visibility listener that retries a clear the browser refused
    _retryHandler: null,

    // Default auto-clear delay (30 seconds)
    AUTO_CLEAR_DELAY: 30000,

    /**
     * Copy text to clipboard with auto-clear
     * @param {string} text - Text to copy
     * @param {boolean} sensitive - If true, auto-clear after delay
     * @returns {Promise<boolean>}
     */
    async copy(text, sensitive = true) {
        try {
            await navigator.clipboard.writeText(text);

            if (sensitive) {
                this._pendingText = text;
                this.scheduleAutoClear();
            } else {
                // The previous secret (if any) is no longer on the clipboard
                this.cancelAutoClear();
            }

            return true;
        } catch (error) {
            console.error('Failed to copy to clipboard:', error);
            return false;
        }
    },

    /**
     * Schedule clipboard auto-clear
     */
    scheduleAutoClear() {
        // Clear any existing timeout and pending retry
        if (this._clearTimeout) {
            clearTimeout(this._clearTimeout);
        }
        this._unbindRetry();

        // Schedule new clear
        this._clearTimeout = setTimeout(() => {
            this._clearTimeout = null;
            this.clear();
        }, this.AUTO_CLEAR_DELAY);
    },

    /**
     * Clear the clipboard if it still holds the sensitive text we copied.
     * When the clipboard can be read without prompting and holds something else
     * (the user copied something since), it is left alone. Browsers refuse
     * clipboard writes while the window is unfocused; the clear is then retried
     * as soon as the window regains focus or becomes visible.
     */
    async clear() {
        if (this._pendingText === null) return;

        const current = await this._readIfPermitted();
        if (current !== null && current !== this._pendingText) {
            this._finish();
            return;
        }

        try {
            await navigator.clipboard.writeText('');
            this._finish();
        } catch (error) {
            // Typically "Document is not focused": try again when the user is back
            console.warn('Could not clear clipboard yet, will retry on focus:', error);
            this._bindRetry();
        }
    },

    /**
     * Cancel scheduled auto-clear
     */
    cancelAutoClear() {
        if (this._clearTimeout) {
            clearTimeout(this._clearTimeout);
            this._clearTimeout = null;
        }
        this._finish();
    },

    /**
     * Read the clipboard only when that is already permitted (never triggers a
     * permission prompt or paste menu)
     * @returns {Promise<string|null>} Clipboard text, or null when not readable
     */
    async _readIfPermitted() {
        try {
            if (!navigator.permissions || !navigator.clipboard?.readText) return null;
            const status = await navigator.permissions.query({ name: 'clipboard-read' });
            if (status.state !== 'granted') return null;
            return await navigator.clipboard.readText();
        } catch (e) {
            // Permission name unsupported (Firefox/Safari) or read refused
            return null;
        }
    },

    /**
     * Retry the clear when the window regains focus or becomes visible
     */
    _bindRetry() {
        if (this._retryHandler) return;
        this._retryHandler = () => {
            if (document.visibilityState === 'hidden') return;
            this.clear();
        };
        window.addEventListener('focus', this._retryHandler);
        document.addEventListener('visibilitychange', this._retryHandler);
    },

    _unbindRetry() {
        if (!this._retryHandler) return;
        window.removeEventListener('focus', this._retryHandler);
        document.removeEventListener('visibilitychange', this._retryHandler);
        this._retryHandler = null;
    },

    /**
     * Nothing left to clear
     */
    _finish() {
        this._pendingText = null;
        this._unbindRetry();
    }
};

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
    module.exports = Clipboard;
}
