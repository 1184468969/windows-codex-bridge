import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const desktopState = path.join(homedir(), '.codex', '.codex-global-state.sqlite');
const projectPrefix = 'codex:project:';

function activeSections(db, owner, ownerScope, states) {
  const entries = Object.entries(states);
  if (!entries.length) return {};
  // Desktop's renderer owner is SHA256(JSON.stringify([userId, accountId])).
  // Read just settings-window identity keys. Values can contain unrelated UI data.
  const identities = db.prepare(`SELECT identity.key AS tuple
    FROM settings, json_each(settings.value) AS identity
    WHERE (settings.scope = ? AND settings.key = 'settings-workspace-owner-v1')
       OR (settings.scope = 'atom' AND settings.key = 'settings-workspace-tabs-v1')`).all(ownerScope);
  for (const {tuple} of identities) {
    let identity;
    try { identity = JSON.parse(tuple); } catch { continue; }
    if (!Array.isArray(identity)) continue;
    const [accountId, userId] = identity;
    if (typeof accountId !== 'string' || typeof userId !== 'string') continue;
    const digest = createHash('sha256').update(JSON.stringify([userId, accountId])).digest('hex');
    if (digest === owner) return states[accountId] ?? {};
  }
  if (entries.length === 1) return entries[0][1];
  throw new Error('无法确定当前桌面工作区的分区，请刷新后重试。');
}

function localProject(record, id, stateDir) {
  if (record?.id !== id || id.startsWith('g-p-') || record.projectOrigin === 'chatgpt'
      || (record.projectKind && record.projectKind !== 'local')
      || (record.hostId && record.hostId !== 'local')) return null;
  // The desktop displays one project per record with its primary working root.
  const root = record.rootPaths?.[0];
  if (typeof root !== 'string' || !/^[a-z]:[\\/]/i.test(root)
      || root.split(/[\\/]/).some(part => part === '..' || part === '.')) return null;
  const shadow = path.win32.join(stateDir, '.chatgpt-projects');
  const relative = path.win32.relative(shadow, root);
  if (!relative || (!relative.startsWith('..' + path.win32.sep) && relative !== '..' && !path.win32.isAbsolute(relative))) return null;
  const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : path.win32.basename(root);
  return {path: root, name, section: '未分区'};
}

export function readDesktopProjects(filename = desktopState) {
  const db = new DatabaseSync(filename, {readOnly: true});
  try {
    db.exec('BEGIN');
    const setting = db.prepare('SELECT value FROM settings WHERE scope = ? AND key = ?');
    const get = (scope, key) => {
      const row = setting.get(scope, key);
      return row ? JSON.parse(row.value) : undefined;
    };
    const records = get('global', 'local-projects');
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('无法读取桌面本机项目目录。');
    const owner = get('global', 'electron-renderer-content-owner');
    const ownerScope = typeof owner === 'string' ? 'electron-owner-atoms:' + owner : 'atom';
    const state = activeSections(db, owner, ownerScope, get(ownerScope, 'sidebar-custom-sections-v3') ?? {});
    const sections = new Map((state.sections ?? []).map(s => ['custom:' + s.id, s]));
    const projects = new Map();
    for (const [id, record] of Object.entries(records)) {
      const project = localProject(record, id, path.dirname(filename));
      if (project) projects.set(projectPrefix + id, project);
    }
    const rows = [];
    const append = (key, section) => {
      const project = projects.get(key);
      if (!project) return;
      rows.push({...project, section});
      projects.delete(key);
    };
    for (const key of new Set([...(state.sectionOrder ?? []), ...sections.keys()])) {
      const section = sections.get(key);
      if (!section?.name?.trim()) continue;
      for (const item of section.itemKeys ?? []) append(item, section.name.trim());
    }
    for (const key of get(ownerScope, 'unified-sidebar-project-order-v1') ?? []) append(key, '未分区');
    for (const id of get('global', 'project-order') ?? []) append(projectPrefix + id, '未分区');
    return [...rows, ...projects.values()];
  } finally {
    db.close();
  }
}
