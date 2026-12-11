import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readDesktopProjects} from './desktop-catalog.mjs';

const account = 'work-a';
const user = 'person-1';
const owner = createHash('sha256').update(JSON.stringify([user, account])).digest('hex');
const scope = 'electron-owner-atoms:' + owner;
const key = id => 'codex:project:' + id;
const project = (id, name = id) => ({id, name, rootPaths: ['D:\\projects\\' + id]});
const section = (id, name, ids) => ({id, name, itemKeys: ids.map(key)});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sidebar-snapshot-'));
  const file = path.join(dir, 'settings.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, {recursive: true}); });
  db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key)) WITHOUT ROWID');
  const write = db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)');
  const put = (scope, key, value) => write.run(scope, key, JSON.stringify(value));
  put('global', 'electron-renderer-content-owner', owner);
  put('atom', 'settings-workspace-tabs-v1', {[JSON.stringify([account, user, 'local'])]: {}});
  return {file, db, put, rows: () => readDesktopProjects(file)};
}

test('open snapshots reflect the current workspace, section order, new projects, renames, moves and deletion', t => {
  const {put, rows} = fixture(t);
  const where = (state) => put(scope, 'sidebar-custom-sections-v3', {
    'older-workspace': {sections: [section('old', '过期分区', ['a', 'b'])]},
    [account]: state
  });
  put('global', 'local-projects', {a: project('a', '甲'), b: project('b', '乙'), c: project('c', '丙')});
  put(scope, 'unified-sidebar-project-order-v1', [key('b'), key('c'), key('a')]);
  where({sections: [section('site', '运维', ['a'])], sectionOrder: ['pinned','custom:site']});
  const labels = () => rows().map(p => p.section + '/' + p.name);
  assert.deepEqual(labels(), ['运维/甲', '未分区/乙', '未分区/丙']);
  put('global', 'local-projects', {a: project('a', '新甲'), b: project('b', '乙'), d: project('d', '新增')});
  where({sections: [section('site', '新分区', ['a']), section('second', '其他分区', ['b', 'd', 'c'])],
    sectionOrder: ['custom:second', 'custom:site']});
  assert.deepEqual(labels(), ['其他分区/乙', '其他分区/新增', '新分区/新甲']);
  where({sections: [section('second', '其他分区', ['a','b'])]});
  assert.deepEqual(labels(), ['其他分区/新甲', '其他分区/乙', '未分区/新增']);
});

test('excludes cloud shadows, foreign hosts, malformed roots, non-project items and stale member keys', t => {
  const {file, put, rows} = fixture(t);
  const valid = project('local');
  const shadowRoot = path.win32.join(path.dirname(file), '.chatgpt-projects', 'shadow');
  put('global', 'local-projects', {
    local: valid, another: {...project('another'), rootPaths:['D:\\primary','D:\\secondary']},
    'g-p-internal': project('g-p-internal'), invalid: project('wrong-id'),
    foreign: {...project('foreign'), hostId:'remote-machine'},
    linked: {...project('linked'), projectOrigin:'chatgpt'},
    shadow: {...project('shadow'), rootPaths:[shadowRoot]},
    unc: {...project('unc'), rootPaths:['\\\\machine\\share']},
    relative: {...project('relative'),rootPaths:['../project']},
    walk: {...project('walk'),rootPaths:['D:\\parent\\..\\other']}
  });
  put('global', 'remote-projects', {remote:project('remote')});
  put('global', 'project-order', ['another','local','remote']);
  put(scope, 'sidebar-custom-sections-v3', {[account]: {sections: [
    {id:'section',name:'分区',itemKeys:['chatgpt:project:local','codex:thread:local',key('stale'),key('remote')]}
  ]}});
  assert.deepEqual(rows(), [
    {path:'D:\\primary',name:'another',section:'未分区'},
    {path:valid.rootPaths[0],name:'local',section:'未分区'}
  ]);
});

test('does not use another owner or guess among conflicting workspace snapshots', t => {
  const {db, put, rows} = fixture(t);
  put('global', 'local-projects', {a:project('a')});
  put('electron-owner-atoms:other', 'sidebar-custom-sections-v3', {[account]:{sections:[section('s','其他账户',['a'])]}});
  assert.equal(rows()[0].section, '未分区');
  db.prepare('DELETE FROM settings WHERE key = ?').run('settings-workspace-tabs-v1');
  put(scope,'sidebar-custom-sections-v3',{one:{sections:[]},two:{sections:[section('s','无法确定',['a'])]}});
  assert.throws(rows,/无法确定/);
});
