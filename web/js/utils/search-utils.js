/**
 * Shared search / visibility utilities
 * Used by HomePage (folder-scoped), SearchPage (global), SecurityPage and Trash
 */
const SearchUtils = {
    /**
     * Normalize an item's tags to an array of strings.
     * Tags are stored as an array; older Nextcloud imports stored a
     * comma-separated string, which is tolerated here.
     * @param {Array|string|null|undefined} tags
     * @returns {string[]}
     */
    normalizeTags(tags) {
        if (Array.isArray(tags)) {
            return tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim());
        }
        if (typeof tags === 'string') {
            return tags.split(',').map(t => t.trim()).filter(Boolean);
        }
        return [];
    },

    /**
     * Build an ancestry index over folder records.
     * Pass ALL folders, including trashed ones (raw LocalDB records or decrypted
     * folders; only id, parent_folder_id and deleted_at are read). A vault is a
     * folder with parent_folder_id === null.
     * @param {Array} allFolders
     * @returns {{get: Function, vaultOf: Function, isLive: Function}}
     */
    folderTree(allFolders) {
        const byId = new Map(allFolders.map(f => [String(f.id), f]));
        const liveCache = new Map();

        /**
         * Walk from a folder up to its vault. Returns the chain [folder, ..., vault],
         * or null when the chain is broken (missing parent or a cycle).
         */
        const chainOf = (folder) => {
            const chain = [];
            const seen = new Set();
            let current = folder;
            while (current) {
                const key = String(current.id);
                if (seen.has(key)) return null;
                seen.add(key);
                chain.push(current);
                if (current.parent_folder_id === null) return chain;
                current = byId.get(String(current.parent_folder_id));
            }
            return null;
        };

        return {
            /** Folder record by id, or null */
            get(id) {
                return id === null || id === undefined ? null : (byId.get(String(id)) || null);
            },

            /**
             * The vault (root folder) a folder belongs to; a vault returns itself.
             * Null when the parent chain does not reach a vault (orphaned).
             */
            vaultOf(folder) {
                if (!folder) return null;
                const chain = chainOf(folder);
                return chain ? chain[chain.length - 1] : null;
            },

            /**
             * True when the folder exists, its chain reaches a vault, and neither
             * it nor any ancestor (vault included) is in the trash. Items in a
             * non-live folder are not part of the visible vault.
             */
            isLive(folderId) {
                const key = String(folderId);
                if (liveCache.has(key)) return liveCache.get(key);
                const folder = byId.get(key);
                const chain = folder ? chainOf(folder) : null;
                const live = !!chain && chain.every(f => !f.deleted_at);
                liveCache.set(key, live);
                return live;
            }
        };
    },

    /**
     * Check if an item matches a search query
     * @param {Object} item - Decrypted item object
     * @param {string} query - Lowercase search query
     * @returns {boolean}
     */
    matchItem(item, query) {
        const data = item.data || item.decrypted_data || {};

        // Check for tag: prefix search
        const tagMatch = query.match(/^tag:(.+)$/);
        if (tagMatch) {
            const tagQuery = tagMatch[1];
            return this.normalizeTags(data.tags).some(tag => tag.toLowerCase().includes(tagQuery));
        }

        const name = (data.name || '').toLowerCase();
        const label = (data.label || '').toLowerCase();
        const issuer = (data.issuer || '').toLowerCase();
        const username = (data.username || '').toLowerCase();
        const email = (data.email || '').toLowerCase();
        const websiteUrl = (data.website_url || '').toLowerCase();
        const content = (data.content || '').toLowerCase();
        const tagsMatch = this.normalizeTags(data.tags).some(tag => tag.toLowerCase().includes(query));

        return name.includes(query) ||
               label.includes(query) ||
               issuer.includes(query) ||
               username.includes(query) ||
               email.includes(query) ||
               websiteUrl.includes(query) ||
               content.includes(query) ||
               tagsMatch;
    },

    /**
     * Check if a folder matches a search query
     * @param {Object} folder - Decrypted folder object
     * @param {string} query - Lowercase search query
     * @returns {boolean}
     */
    matchFolder(folder, query) {
        if (query.match(/^tag:.+$/)) return false;
        const name = (folder.name || folder.decrypted_name || '').toLowerCase();
        return name.includes(query);
    }
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = SearchUtils;
}
