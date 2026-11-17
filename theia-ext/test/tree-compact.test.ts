/**
 * 文件树「单子目录链」拼接的单测（纯逻辑）。
 *
 * 覆盖：单链拼接、遇到文件/多子项即停止、未探测目录按普通行、环与超深链的防御。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { MAX_COMPACT_DEPTH, compactChainOf } from '../src/browser/dataforge/explorer/tree-compact';

interface Node {
    name: string;
    path: string;
    type: 'file' | 'folder';
}

const dir = (path: string, name = path.split('/').pop() ?? path): Node => ({ name, path, type: 'folder' });
const file = (path: string, name = path.split('/').pop() ?? path): Node => ({ name, path, type: 'file' });

/** 从 { 父路径: 子节点 } 构造缓存 */
function cacheOf(entries: Record<string, Node[]>): Map<string, Node[]> {
    return new Map(Object.entries(entries));
}

describe('单子目录链拼接', () => {
    test('多层目录中间没有文件时拼成一条链', () => {
        const java = dir('/p/spark-app/src/main/java');
        const com = dir('/p/spark-app/src/main/java/com');
        const bigdata = dir('/p/spark-app/src/main/java/com/bigdata');
        const childrenOf = cacheOf({
            [java.path]: [com],
            [com.path]: [bigdata],
            [bigdata.path]: [dir('/p/spark-app/src/main/java/com/bigdata/common'), file('/p/spark-app/src/main/java/com/bigdata/App.java')]
        });
        const chain = compactChainOf(java, childrenOf);
        assert.deepEqual(chain.map(item => item.name), ['java', 'com', 'bigdata']);
    });

    test('中间层出现文件就停止合并，不会藏起文件', () => {
        const java = dir('/p/java');
        const com = dir('/p/java/com');
        const childrenOf = cacheOf({
            [java.path]: [com],
            [com.path]: [dir('/p/java/com/job'), file('/p/java/com/notes.txt')]
        });
        const chain = compactChainOf(java, childrenOf);
        assert.deepEqual(chain.map(item => item.name), ['java', 'com']);
    });

    test('多个子目录 / 唯一子项是文件时都不拼接', () => {
        const multi = dir('/p/multi');
        const singleFile = dir('/p/single-file');
        const childrenOf = cacheOf({
            [multi.path]: [dir('/p/multi/a'), dir('/p/multi/b')],
            [singleFile.path]: [file('/p/single-file/only.sql')]
        });
        assert.deepEqual(compactChainOf(multi, childrenOf).map(item => item.name), ['multi']);
        assert.deepEqual(compactChainOf(singleFile, childrenOf).map(item => item.name), ['single-file']);
    });

    test('未探测的目录只展示自己（链停在缓存缺失处）', () => {
        const java = dir('/p/java');
        const com = dir('/p/java/com');
        const childrenOf = cacheOf({ [java.path]: [com] });
        assert.deepEqual(compactChainOf(java, childrenOf).map(item => item.name), ['java', 'com']);
    });

    test('空目录 / 无缓存目录不拼接', () => {
        const empty = dir('/p/empty');
        assert.deepEqual(compactChainOf(empty, cacheOf({ [empty.path]: [] })).map(item => item.name), ['empty']);
        assert.deepEqual(compactChainOf(empty, new Map()).map(item => item.name), ['empty']);
    });

    test('链深上限与自引用环都不会无限循环', () => {
        const loop: Node = dir('/p/loop');
        // 自己作为自己的唯一子目录：防御异常数据
        const selfRef = cacheOf({ [loop.path]: [loop] });
        assert.deepEqual(compactChainOf(loop, selfRef).map(item => item.name), ['loop']);

        const entries: Record<string, Node[]> = {};
        let path = '/p/d0';
        for (let index = 0; index < MAX_COMPACT_DEPTH + 5; index++) {
            const next = `/p/d${index + 1}`;
            entries[path] = [dir(next)];
            path = next;
        }
        entries[path] = [file(`${path}/x.sql`)];
        const chain = compactChainOf(dir('/p/d0'), cacheOf(entries));
        assert.equal(chain.length, MAX_COMPACT_DEPTH);
    });
});
