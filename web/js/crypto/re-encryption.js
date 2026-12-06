/**
 * Re-Encryption Service (Canonical Data Layer)
 *
 * Handles secure re-encryption of vault data when:
 * 1. Changing master password (same KDF, new password)
 * 2. Changing KDF settings (same password, new KDF)
 *
 * SAFETY GUARANTEES:
 * - Backup saved to IndexedDB before re-encryption starts
 * - For cloud mode: If sync fails, tries to restore old key first;
 *   falls back to delete-DB + logout only if restore fails
 * - Merge-on-write: only encrypted fields are merged into existing records
 * - All crypto happens in the Web Worker via CryptoAPI.reEncryptWithNewKey()
 * - Files (file items and files attached to password items) are re-encrypted
 *   one by one with progress tracking
 *
 * UI layer lives in SettingsBase.performReEncryption() (base.js)
 */

const ReEncryption = {
    // Progress tracking
    _onProgress: null,
    _aborted: false,

    /**
     * Main re-encryption entry point
     * Called by both master password change and KDF change
     *
     * @param {Object} options
     * @param {string} options.oldPassword - Current master password
     * @param {string} options.newPassword - New master password (same as old for KDF change)
     * @param {Object} options.oldKdf - Current KDF settings { memory, iterations, parallelism }
     * @param {Object} options.newKdf - New KDF settings (same as old for password change)
     * @param {string} options.mode - 'password_change' or 'kdf_change' (caller decides, no guessing)
     * @param {Function} options.onProgress - Progress callback (stage, percent, message)
     * @param {boolean} options.skipPasswordVerification - Skip old password verification (for recovery flow)
     * @returns {Promise<{success: boolean, newSalt?: string, newKdf?: Object, error?: string}>}
     */
    async reEncrypt({ oldPassword, newPassword, oldKdf, newKdf, mode, onProgress, skipPasswordVerification = false }) {
        this._onProgress = onProgress || (() => {});
        this._aborted = false;

        const isLocalMode = App?.state?.isLocalMode ||
                           localStorage.getItem('keyhive_mode') === 'local';

        // CRITICAL: Set re-encryption lock to block ALL sync/refresh operations
        if (typeof App !== 'undefined') {
            App.lock('reencryption');
        }

        // Tracked so a failure between the key switch and the local save can put the
        // old key back (otherwise new items would be encrypted under a key nobody saved)
        let oldAuth = null;
        let keySwitched = false;
        let localSaved = false;

        try {
            // Step 1: Check prerequisites
            this._progress('checking', 0, 'Checking prerequisites...');

            if (!isLocalMode) {
                // Cloud mode: Must be online
                const isOnline = typeof Connectivity !== 'undefined'
                    ? Connectivity.isOnline()
                    : navigator.onLine;

                if (!isOnline) {
                    if (typeof App !== 'undefined') App.unlock();
                    return {
                        success: false,
                        error: 'You must be online to change encryption settings for cloud storage. Please connect to the internet and try again.'
                    };
                }

                // Queued offline changes hold ciphertext under the OLD key and are not
                // re-encrypted; uploading them after the change would store data
                // nobody can decrypt. They must reach the server first.
                const pending = typeof LocalDB !== 'undefined' ? await LocalDB.getPendingChanges() : [];
                if (pending.length > 0) {
                    if (typeof App !== 'undefined') App.unlock();
                    return {
                        success: false,
                        error: 'Some changes on this device have not synced yet. Wait for them to sync, then try again.'
                    };
                }
            }

            // Verify old password (skip for recovery flow where key is already loaded)
            if (!skipPasswordVerification) {
                this._progress('checking', 10, 'Verifying current password...');
                const isValid = await CryptoAPI.verifyMasterPassword(oldPassword);
                if (!isValid) {
                    if (typeof App !== 'undefined') App.unlock();
                    return { success: false, error: 'Current password is incorrect' };
                }
            } else {
                // For recovery, just verify vault is unlocked
                const isUnlocked = await CryptoAPI.isUnlocked();
                if (!isUnlocked) {
                    if (typeof App !== 'undefined') App.unlock();
                    return { success: false, error: 'Vault is not unlocked' };
                }
            }

            // Step 2: Get all data. Cloud: pull the server copy first, so items other
            // devices added are re-encrypted too (the server refuses a rotation that
            // leaves any row out).
            this._progress('loading', 15, 'Loading vault data...');
            if (!isLocalMode) {
                try {
                    await Vault._syncFromServer({ duringLock: true });
                } catch (e) {
                    if (typeof App !== 'undefined') App.unlock();
                    return { success: false, error: 'Could not load your vault from the server. Nothing was changed; please try again.' };
                }
            }
            const vaultData = await this._loadAllData();

            if (this._aborted) {
                if (typeof App !== 'undefined') App.unlock();
                return { success: false, error: 'Operation cancelled' };
            }

            // Step 3: Download and decrypt stored files BEFORE key switch (cloud only)
            let decryptedFiles = [];
            if (!isLocalMode) {
                const fileItems = await this._itemsWithStoredFiles(vaultData.items);
                if (fileItems.length > 0) {
                    this._progress('files', 20, `Downloading ${fileItems.length} files...`);
                    decryptedFiles = await this._downloadAndDecryptFiles(fileItems);
                }
            }

            if (this._aborted) {
                if (typeof App !== 'undefined') App.unlock();
                return { success: false, error: 'Operation cancelled' };
            }

            // Step 4: Generate new salt and save backup
            this._progress('preparing', 35, 'Preparing new encryption...');
            const newSalt = await CryptoAPI.generateSalt();

            // CRITICAL: Save backup before re-encryption (allows recovery if anything fails)
            if (typeof LocalDB !== 'undefined') {
                const currentAuth = await LocalDB.getOfflineAuth();
                oldAuth = currentAuth;
                await LocalDB.saveReencryptionBackup({
                    status: 'in_progress',
                    mode: mode,
                    old_salt: currentAuth?.salt,
                    old_kdf: currentAuth?.kdf || oldKdf,
                    new_salt: newSalt,
                    new_kdf: newKdf,
                    started_at: DateUtils.now()
                });
            }

            // Step 5: Re-encrypt everything in memory (this switches the key!)
            this._progress('encrypting', 40, 'Re-encrypting vault data...');
            const reEncryptedData = await this._reEncryptAllData(
                vaultData,
                newPassword,
                newSalt,
                newKdf
            );
            keySwitched = true;

            // Step 6: Re-encrypt files with new key
            let reEncryptedFiles = [];
            if (decryptedFiles.length > 0) {
                this._progress('encrypting', 50, 'Re-encrypting files...');
                reEncryptedFiles = await this._reEncryptDecryptedFiles(decryptedFiles);
            }

            // Step 7: Merge re-encrypted data into IndexedDB
            this._progress('saving', 60, 'Saving re-encrypted data...');
            await this._saveToIndexedDB(reEncryptedData, newSalt, newKdf);
            localSaved = true;

            // Step 8: For cloud mode, sync to server
            if (!isLocalMode) {
                this._progress('syncing', 70, 'Syncing with server...');

                try {
                    // Check online status again
                    const stillOnline = typeof Connectivity !== 'undefined'
                        ? Connectivity.isOnline()
                        : navigator.onLine;

                    if (!stillOnline) {
                        throw new Error('Lost connection during sync');
                    }

                    // Sync vault data to server (mode decides endpoint)
                    await this._syncToServer(newSalt, newKdf, reEncryptedData, mode);

                } catch (syncError) {
                    console.error('[ReEncryption] Sync failed:', syncError);
                    this._progress('recovering', 0, 'Sync failed, recovering...');

                    const outcome = await this._resolveSyncFailure(oldPassword, newSalt);
                    if (outcome !== 'committed') {
                        if (typeof App !== 'undefined') App.unlock();
                        return {
                            success: false,
                            error: outcome === 'reverted'
                                ? ((syncError && syncError.status === 409 && syncError.message)
                                    || 'The change could not be saved to the server. Nothing was changed; your vault key is still the old one.')
                                : 'Could not confirm whether the change was saved. You have been signed out. Log in and try your NEW vault key first, then the old one.'
                        };
                    }
                    // The server did commit (only the response was lost): carry on.
                }
            }

            // Step 9: Upload re-encrypted files. The new key is committed at this point,
            // so an upload failure is not a sync failure: it must not trigger the
            // old-key recovery, and it must be reported, never swallowed.
            let failedFileUploads = [];
            if (!isLocalMode && reEncryptedFiles.length > 0) {
                this._progress('uploading', 80, `Uploading ${reEncryptedFiles.length} files...`);
                failedFileUploads = await this._uploadReEncryptedFiles(reEncryptedFiles);
            }

            // Step 10: Finalize
            this._progress('finalizing', 95, 'Finalizing...');

            // Clear backup - re-encryption completed successfully
            if (typeof LocalDB !== 'undefined') {
                await LocalDB.clearReencryptionBackup();
            }

            this._progress('complete', 100, 'Re-encryption complete!');

            // Clear re-encryption lock and resume sync
            if (typeof App !== 'undefined') {
                App.unlock();
            }

            const warning = failedFileUploads.length
                ? `${failedFileUploads.length} file(s) could not be uploaded with the new encryption and cannot be opened. Re-add them from your own copies.`
                : null;

            return { success: true, newSalt, newKdf, warning };

        } catch (error) {
            console.error('[ReEncryption] Error:', error);

            // Failed after the worker switched to the new key but before anything was
            // saved: local data is still under the old key, so the old key goes back.
            let keyRestored = true;
            if (keySwitched && !localSaved) {
                keyRestored = await this._restoreOldKey(oldPassword, oldAuth);
                if (typeof LocalDB !== 'undefined') {
                    await LocalDB.clearReencryptionBackup().catch(() => {});
                }
            }

            // Clear re-encryption lock and resume sync
            if (typeof App !== 'undefined') {
                App.unlock();
                // Could not prove the old key: lock rather than keep writing with a wrong one
                if (!keyRestored) App.lockVault();
            }

            return {
                success: false,
                error: error.message || 'Re-encryption failed'
            };
        }
    },

    /**
     * Abort ongoing re-encryption (best effort)
     */
    abort() {
        this._aborted = true;
    },

    /**
     * Report progress
     */
    _progress(stage, percent, message) {
        console.log(`[ReEncryption] ${stage}: ${percent}% - ${message}`);
        if (this._onProgress) {
            this._onProgress(stage, percent, message);
        }
    },

    /**
     * Load all data from IndexedDB
     */
    async _loadAllData() {
        const folders = await LocalDB.getAll(LocalDB.STORES.FOLDERS);
        const items = await LocalDB.getAll(LocalDB.STORES.ITEMS);

        return { folders, items };
    },

    /**
     * Re-encrypt all vault data
     * This happens in the crypto worker to keep keys secure
     */
    async _reEncryptAllData(vaultData, newPassword, newSalt, newKdf) {
        const { folders, items } = vaultData;

        // Prepare items for re-encryption
        // Items have: encrypted_data
        // Folders (including vaults) have: encrypted_name, encrypted_icon

        const allEncrypted = [];

        // Add items
        for (const item of items) {
            if (item.encrypted_data) {
                allEncrypted.push({
                    _type: 'item',
                    id: item.id,
                    encrypted_data: item.encrypted_data,
                    original: item
                });
            }
        }

        // Add folders (including vaults which are root folders)
        for (const folder of folders) {
            if (folder.encrypted_name || folder.encrypted_icon) {
                allEncrypted.push({
                    _type: 'folder',
                    id: folder.id,
                    encrypted_name: folder.encrypted_name,
                    encrypted_icon: folder.encrypted_icon,
                    original: folder
                });
            }
        }

        // Call crypto worker to re-encrypt everything
        const result = await CryptoAPI.reEncryptWithNewKey(
            allEncrypted,
            newPassword,
            newSalt,
            newKdf
        );

        // Map results back - only need re-encrypted fields (merge happens in _saveToIndexedDB)
        const reEncryptedFolders = [];
        const reEncryptedItems = [];

        for (const item of result.items) {
            const original = allEncrypted.find(e => e.id === item.id);
            if (!original) continue;

            switch (original._type) {
                case 'item':
                    reEncryptedItems.push({
                        id: item.id,
                        encrypted_data: item.encrypted_data,
                        // The version re-encrypted: the server refuses the rotation if
                        // another device saved the item since (its edit would be lost)
                        version: original.original.version
                    });
                    break;
                case 'folder':
                    reEncryptedFolders.push({
                        id: item.id,
                        encrypted_name: item.encrypted_name,
                        encrypted_icon: item.encrypted_icon
                    });
                    break;
            }
        }

        return {
            folders: reEncryptedFolders,
            items: reEncryptedItems,
            newSalt: newSalt,
            verificationHash: result.verificationHash
        };
    },

    /**
     * Save re-encrypted data to IndexedDB using merge-on-write
     * Only updates encrypted fields in existing records, preserving metadata
     */
    async _saveToIndexedDB(data, newSalt, newKdf) {
        const { folders, items } = data;

        // Get existing records from IndexedDB
        const existingItems = await LocalDB.getAll(LocalDB.STORES.ITEMS);
        const existingFolders = await LocalDB.getAll(LocalDB.STORES.FOLDERS);

        // Create lookup maps for re-encrypted data
        const reEncryptedItemsMap = new Map(items.map(i => [i.id, i]));
        const reEncryptedFoldersMap = new Map(folders.map(f => [f.id, f]));

        // Merge re-encrypted fields into existing items
        const mergedItems = existingItems.map(item => {
            const reEnc = reEncryptedItemsMap.get(item.id);
            return reEnc ? { ...item, encrypted_data: reEnc.encrypted_data } : item;
        });

        const mergedFolders = existingFolders.map(folder => {
            const reEnc = reEncryptedFoldersMap.get(folder.id);
            return reEnc ? { ...folder, encrypted_name: reEnc.encrypted_name, encrypted_icon: reEnc.encrypted_icon } : folder;
        });

        // CRITICAL: Write everything in a single atomic transaction.
        // If the app crashes mid-write, IndexedDB rolls back entirely — no mixed state.
        await LocalDB.saveReencryptionAtomically(mergedItems, mergedFolders, newSalt, newKdf);
    },

    /**
     * Sync re-encrypted data to server (cloud mode only)
     * Uses mode to pick the correct API endpoint
     */
    async _syncToServer(newSalt, newKdf, data, mode) {
        // data.items = [{id, encrypted_data}, ...] (all items including file metadata)
        // data.folders = [{id, encrypted_name, encrypted_icon}, ...] (includes vaults)
        // File *content* is re-encrypted and uploaded separately via _uploadReEncryptedFiles
        const { items, folders } = data;

        let response;

        if (mode === 'kdf_change') {
            response = await ApiClient.changeKdf(newSalt, newKdf, items, folders);
        } else {
            // password_change
            response = await ApiClient.changeMaster(newSalt, items, folders);
        }

        if (!response.success) {
            throw new Error(response.message || 'Server sync failed');
        }

        return response;
    },

    /**
     * Does the worker's current key decrypt the local data? Checked on a folder
     * name (every vault has one). Vacuously true when there is nothing to check.
     * @returns {Promise<boolean>}
     */
    async _keyDecryptsLocalData() {
        const folders = await LocalDB.getAll(LocalDB.STORES.FOLDERS);
        const probe = folders.find(f => f.encrypted_name);
        if (!probe) return true;
        try {
            await CryptoAPI.decrypt(probe.encrypted_name);
            return true;
        } catch (e) {
            return false;
        }
    },

    /**
     * Put the pre-change key back into the worker and prove it works.
     * @returns {Promise<boolean>} false = could not restore (caller must lock)
     */
    async _restoreOldKey(oldPassword, oldAuth) {
        try {
            if (!oldPassword || !oldAuth?.salt) return false;
            await CryptoAPI.deriveKey(oldPassword, oldAuth.salt, oldAuth.kdf);
            return await this._keyDecryptsLocalData();
        } catch (e) {
            console.error('[ReEncryption] Could not restore the old key:', e);
            return false;
        }
    },

    /**
     * Work out what a failed changeMaster/changeKdf call actually did, and get
     * this device consistent with the server again.
     *
     * Local IndexedDB already holds the NEW-key data and the worker the NEW key.
     * The server's current salt tells which key is in force:
     *  - newSalt: it committed and only the response was lost -> 'committed'
     *  - anything else: it did not commit. Restore the old key, prove it works on
     *    server data, and replace the local copy with the server's -> 'reverted'
     *  - unreachable / old key unprovable: wipe local data and sign out; the
     *    server copy is intact either way -> 'unknown'
     *
     * @returns {Promise<'committed'|'reverted'|'unknown'>}
     */
    async _resolveSyncFailure(oldPassword, newSalt) {
        try {
            const saltResponse = await ApiClient.getSalt();
            const serverSalt = saltResponse?.data?.salt;
            const serverKdf = saltResponse?.data?.kdf;

            if (serverSalt && serverSalt === newSalt) {
                return 'committed';
            }

            if (serverSalt && oldPassword) {
                await CryptoAPI.deriveKey(oldPassword, serverSalt, serverKdf);
                // The change did not happen: drop its backup first, or the
                // "incomplete re-encryption" guard blocks the re-sync below
                await LocalDB.clearReencryptionBackup();
                await Vault._syncFromServer({ duringLock: true });

                // The old key must decrypt the server's data, or it is not the old key
                // (the recovery-code flow has no old password to derive it from).
                if (!await this._keyDecryptsLocalData()) {
                    throw new Error('Restored key does not decrypt the vault');
                }

                await LocalDB.saveOfflineAuth(serverSalt, serverKdf);
                return 'reverted';
            }
        } catch (e) {
            console.error('[ReEncryption] Could not restore a consistent state:', e);
        }

        // Last resort: drop the local copy and sign out. The server holds a complete
        // vault under exactly one key, whichever it is.
        try {
            if (typeof App !== 'undefined') {
                // Real sign-out: ends the session, deletes this user's cloud cache,
                // locks the key and shows the start screen
                App.unlock(); // release the re-encryption lock so logout can proceed
                await App.logout();
            } else {
                await LocalDB.deleteDatabase();
                await CryptoAPI.lock();
            }
        } catch (e) {
            console.error('[ReEncryption] Sign-out cleanup failed:', e);
        }
        return 'unknown';
    },

    /**
     * Run an API call, waiting out the server's per-minute rate limit (429)
     * instead of failing: a vault with dozens of files exceeds the file limits.
     */
    async _waitOutRateLimit(call) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await call();
            } catch (e) {
                if (e && e.status === 429 && attempt < 6) {
                    await new Promise(r => setTimeout(r, 15000));
                    continue;
                }
                throw e;
            }
        }
    },

    /**
     * The items whose file content is stored on the server, under the item's ID and
     * encrypted with the vault key: every file item, and every password item with a
     * file attached (attached_file, ViewPage.saveAttachmentFromPopup). Leaving the
     * attachments out kept them under the old key: unreadable after the change.
     * Whether a password item has one is only in its encrypted data, so it is
     * decrypted here with the current (old) key. A failure throws before the key
     * switch, so nothing has changed; the worker's re-encryption would fail on the
     * same item anyway.
     */
    async _itemsWithStoredFiles(items) {
        const withFiles = [];
        for (const item of items) {
            if (item.item_type === 'file') {
                withFiles.push(item);
                continue;
            }
            if (item.item_type !== 'password' || !item.encrypted_data) continue;

            let data;
            try {
                data = await CryptoAPI.decryptObject(item.encrypted_data);
            } catch (e) {
                throw new Error('An item in your vault could not be decrypted. Nothing was changed.');
            }
            if (data && data.attached_file) {
                withFiles.push(item);
            }
        }
        return withFiles;
    },

    /**
     * Download and decrypt all files BEFORE key switch
     * This must be called while the OLD key is still active in the worker
     */
    async _downloadAndDecryptFiles(fileItems) {
        const decryptedFiles = [];
        const total = fileItems.length;

        for (let i = 0; i < fileItems.length; i++) {
            if (this._aborted) {
                throw new Error('Operation cancelled');
            }

            const item = fileItems[i];
            this._progress('files', 20 + Math.floor((i / total) * 15),
                `Downloading file ${i + 1}/${total}...`);

            // Every failure here aborts BEFORE the key switch, so nothing has changed
            // yet. Skipping a file instead left it encrypted under a key that would
            // no longer exist once the change completed: permanently unreadable.
            let downloadResponse;
            try {
                downloadResponse = await this._waitOutRateLimit(() => ApiClient.downloadFile(item.id));
            } catch (e) {
                if (e && e.status === 404) {
                    continue; // nothing stored for this item, nothing to re-encrypt
                }
                throw new Error(`Could not download file ${i + 1} of ${total}. Nothing was changed; please try again.`);
            }

            const encryptedBase64 = downloadResponse?.data?.encrypted_content ||
                                    downloadResponse?.data?.content;
            if (!downloadResponse?.success || !encryptedBase64) {
                throw new Error(`Could not download file ${i + 1} of ${total}. Nothing was changed; please try again.`);
            }

            let decryptedData;
            try {
                // Decrypt with current (OLD) key
                decryptedData = await CryptoAPI.decryptFile(encryptedBase64);
            } catch (e) {
                throw new Error(`File ${i + 1} of ${total} could not be decrypted. Nothing was changed.`);
            }

            decryptedFiles.push({ id: item.id, decryptedData });
        }

        return decryptedFiles;
    },

    /**
     * Re-encrypt decrypted files with the NEW key
     * This must be called AFTER the key switch
     */
    async _reEncryptDecryptedFiles(decryptedFiles) {
        const reEncryptedFiles = [];

        for (const file of decryptedFiles) {
            if (this._aborted) {
                throw new Error('Operation cancelled');
            }

            // Re-encrypt with NEW key. A failure aborts before anything is saved or synced.
            const reEncryptedData = await CryptoAPI.encryptFile(file.decryptedData);
            reEncryptedFiles.push({
                id: file.id,
                encryptedData: reEncryptedData
            });
        }

        return reEncryptedFiles;
    },

    /**
     * Upload re-encrypted files to server
     */
    async _uploadReEncryptedFiles(reEncryptedFiles) {
        const total = reEncryptedFiles.length;
        const failed = [];

        for (let i = 0; i < reEncryptedFiles.length; i++) {
            if (this._aborted) {
                throw new Error('Operation cancelled');
            }

            const file = reEncryptedFiles[i];
            this._progress('uploading', 80 + Math.floor((i / total) * 15),
                `Uploading file ${i + 1}/${total}...`);

            // The new key is already committed on the server, so a file that fails
            // to upload is unreadable. Retry, and report what still failed.
            let uploaded = false;
            for (let attempt = 1; attempt <= 3 && !uploaded; attempt++) {
                try {
                    const response = await this._waitOutRateLimit(() => ApiClient.updateFileContent(file.id, file.encryptedData));
                    uploaded = !!response.success;
                } catch (e) {
                    console.error(`[ReEncryption] Upload of file ${file.id} failed (attempt ${attempt}):`, e);
                }
                if (!uploaded && attempt < 3) {
                    await new Promise(r => setTimeout(r, 1000 * attempt));
                }
            }
            if (!uploaded) {
                failed.push(file.id);
            }
        }

        return failed;
    }
};
