/**
 * Session Timeout Manager
 * Auto-locks vault after period of inactivity
 */

const SessionTimeout = {
    timeout: 15 * 60 * 1000, // 15 minutes default
    lastActivity: Date.now(),
    timer: null,
    warningTimer: null,
    warningCallback: null,
    lockCallback: null,
    active: false,   // true only while the vault is unlocked
    _bound: false,

    /**
     * Start tracking after an unlock. Safe to call on every unlock.
     * @param {Object} options
     */
    init(options = {}) {
        this.timeout = (options.timeout != null ? options.timeout : 15) * 60 * 1000;
        this.warningCallback = options.onWarning || null;
        this.lockCallback = options.onLock || null;
        this.active = true;

        this.bindEvents();
        this.extend();
    },

    /**
     * Bind activity events once. Only real user input counts as activity:
     * background syncs and health checks must never keep the vault unlocked.
     */
    bindEvents() {
        if (this._bound) return;
        this._bound = true;

        const events = ['click', 'keydown', 'mousemove', 'scroll', 'touchstart'];
        events.forEach(event => {
            document.addEventListener(event, () => this.recordActivity(), { passive: true });
        });

        // Timers are throttled or frozen while the app is hidden or suspended
        // (mobile, sleeping laptop). On return, lock if the timeout already passed.
        const checkElapsed = () => {
            if (this.active && this.timeout > 0 && Date.now() - this.lastActivity >= this.timeout) {
                this.lock();
            }
        };
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') checkElapsed();
        });
        window.addEventListener('focus', checkElapsed);
    },

    /**
     * Record user activity
     */
    recordActivity() {
        if (!this.active) return;
        // An overdue lock wins over the activity that would have postponed it
        if (this.timeout > 0 && Date.now() - this.lastActivity >= this.timeout) {
            this.lock();
            return;
        }
        this.lastActivity = Date.now();
        this.resetTimer();
    },

    /**
     * Reset the timeout timer
     */
    resetTimer() {
        this.clearTimers();

        if (!this.active || this.timeout === 0) {
            return; // Locked, or never timeout
        }

        // Warning 1 minute before lock
        const warningTime = this.timeout - 60000;
        if (warningTime > 0 && this.warningCallback) {
            this.warningTimer = setTimeout(() => {
                this.warningCallback(60); // 60 seconds warning
            }, warningTime);
        }

        // Lock timer
        this.timer = setTimeout(() => {
            this.lock();
        }, this.timeout);
    },

    /**
     * Lock the vault. The callback (App.lockVault) defers while a critical
     * operation (re-encryption, import) holds the UI lock, so it alone locks.
     */
    async lock() {
        this.stop();

        if (this.lockCallback) {
            await this.lockCallback();
        } else if (typeof Vault !== 'undefined') {
            await Vault.lock();
        }
    },

    /**
     * Update timeout setting
     * @param {number} minutes - Timeout in minutes (0 = never)
     */
    setTimeout(minutes) {
        this.timeout = minutes * 60 * 1000;
        this.extend();
    },

    /**
     * Get remaining time
     * @returns {number} - Milliseconds until lock
     */
    getRemaining() {
        if (this.timeout === 0) return Infinity;
        return Math.max(0, this.timeout - (Date.now() - this.lastActivity));
    },

    /**
     * Extend session (reset timer without activity)
     */
    extend() {
        this.lastActivity = Date.now();
        this.resetTimer();
    },

    clearTimers() {
        if (this.timer) clearTimeout(this.timer);
        if (this.warningTimer) clearTimeout(this.warningTimer);
        this.timer = null;
        this.warningTimer = null;
    },

    /**
     * Stop tracking (lock, logout)
     */
    stop() {
        this.active = false;
        this.clearTimers();
    },
};

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
    module.exports = SessionTimeout;
}
