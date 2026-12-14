'use strict';

// 从 Unity 文本 prefab 中提取 ---@field 需要的节点名，以及节点名第二段绑定的成员方法。
// 字段规则与 Assets/_Local/Editor/Tools/GameObjectMenu.cs 里的
// LuaFields.GenerateLuaFields(GameObject go) 一致，只保留 fields，忽略 functions。
// 方法名来自 LuaGo:InitObjects 里 BindFunction 的 funcname：
//   uiname<分隔符>funcname<分隔符>sename
// 嵌套 prefab 只补回它在当前 prefab 里被改名的根节点，内部节点仍然不处理。

// 返回/关闭是框架标准回调，不作为可补全的成员方法。
const IGNORED_METHODS = ['OnClickReturn', 'OnClickClose'];

function unquoteYaml(value) {
    if (value.length >= 2 && value[0] === "'" && value[value.length - 1] === "'") {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
        return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return value;
}

function parsePrefabText(text) {
    const rects = new Map(); // RectTransform fileID -> { goId, fatherId }
    const children = new Map(); // RectTransform fileID -> [child RectTransform fileID]
    const goNames = new Map(); // GameObject fileID -> name
    const instances = new Map(); // PrefabInstance fileID -> 在当前 prefab 里的改名
    const strippedRects = new Map(); // stripped RectTransform fileID -> PrefabInstance fileID

    let type = 0;
    let id = 0;
    let goId = 0;
    let fatherId = 0;
    let childIds = [];
    let inChildren = false;
    let isRect = false;
    let isStrippedRect = false;
    let instanceName = null;
    let modProperty = null;
    let modValue = null;

    // m_Modifications 的每一项按 propertyPath + value 成对出现，遇到下一项或块结束才收尾。
    function finishModification() {
        if (modProperty === 'm_Name' && modValue) {
            instanceName = modValue;
        }
        modProperty = null;
        modValue = null;
    }

    function flush() {
        if (isRect) {
            rects.set(id, { goId, fatherId });
            children.set(id, childIds);
        }
        if (type === 1001) {
            finishModification();
            instances.set(id, instanceName);
        }
    }

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (line.startsWith('--- !u!')) {
            flush();
            const m = /^--- !u!(\d+) &(\d+)/.exec(line);
            type = m ? Number(m[1]) : 0;
            id = m ? Number(m[2]) : 0;
            goId = 0;
            fatherId = 0;
            childIds = [];
            inChildren = false;
            isRect = type === 224 && !/\bstripped\b/.test(line);
            isStrippedRect = type === 224 && /\bstripped\b/.test(line);
            instanceName = null;
            modProperty = null;
            modValue = null;
            continue;
        }

        if (type === 1) {
            const m = /^  m_Name:\s?(.*)$/.exec(line);
            if (m) {
                goNames.set(id, unquoteYaml(m[1]));
            }
            continue;
        }

        if (type === 1001) {
            if (/^\s*-\s+target:/.test(line)) {
                finishModification();
                continue;
            }
            let m = /^\s*propertyPath:\s*(.+?)\s*$/.exec(line);
            if (m) {
                modProperty = m[1];
                continue;
            }
            m = /^\s*value:\s?(.*)$/.exec(line);
            if (m) {
                modValue = unquoteYaml(m[1]);
            }
            continue;
        }

        if (isStrippedRect) {
            const m = /^\s*m_PrefabInstance:\s*\{fileID: (\d+)\}/.exec(line);
            if (m) {
                strippedRects.set(id, Number(m[1]));
            }
            continue;
        }

        if (type !== 224 || !isRect) {
            continue;
        }

        if (inChildren) {
            const cm = /^  - \{fileID: (\d+)\}/.exec(line);
            if (cm) {
                childIds.push(Number(cm[1]));
                continue;
            }
            inChildren = false;
        }

        let m = /^  m_GameObject: \{fileID: (\d+)\}/.exec(line);
        if (m) {
            goId = Number(m[1]);
            continue;
        }
        m = /^  m_Father: \{fileID: (\d+)\}/.exec(line);
        if (m) {
            fatherId = Number(m[1]);
            continue;
        }
        if (/^  m_Children:\s*$/.test(line)) {
            inChildren = true;
            childIds = [];
        }
    }

    flush();
    return { rects, children, goNames, instances, strippedRects };
}

// 按 GetComponentsInChildren 的顺序（深度优先、根节点在前）列出节点名。
// 嵌套 prefab 的根在这里是 stripped RectTransform，只能取它在当前 prefab 里的改名。
function orderedRectNames({ rects, children, goNames, instances, strippedRects }) {
    const roots = [];
    for (const rectId of rects.keys()) {
        const rect = rects.get(rectId);
        if (!rect.fatherId || !rects.has(rect.fatherId)) {
            roots.push(rectId);
        }
    }

    const out = [];
    const visited = new Set();
    const emittedInstances = new Set();
    const emitInstanceName = (instanceId) => {
        const name = instances.get(instanceId);
        if (!name || emittedInstances.has(instanceId)) {
            return;
        }
        emittedInstances.add(instanceId);
        out.push(name);
    };

    const visit = (rectId) => {
        if (visited.has(rectId)) {
            return;
        }
        visited.add(rectId);
        const rect = rects.get(rectId);
        if (rect && rect.goId) {
            const name = goNames.get(rect.goId);
            if (name !== undefined) {
                out.push(name);
            }
        }
        for (const childId of children.get(rectId) || []) {
            if (rects.has(childId)) {
                visit(childId);
            } else if (strippedRects.has(childId)) {
                emitInstanceName(strippedRects.get(childId));
            }
        }
    };

    for (const rootId of roots) {
        visit(rootId);
    }
    // 防御：层级不完整的节点也按文档顺序补上。
    for (const rectId of rects.keys()) {
        visit(rectId);
    }
    // 没挂进 m_Children 的嵌套 prefab 实例，按文档顺序补上改名。
    for (const instanceId of instances.keys()) {
        emitInstanceName(instanceId);
    }
    return out;
}

function extractFields(names) {
    const fields = [];
    const methods = [];
    let matched = false;
    let separator = ' ';
    let start = '';

    for (const name of names) {
        if (!matched) {
            if (name.startsWith('m') || name.startsWith(':')) {
                matched = true;
                separator = ':';
                start = 'm';
            } else if (name.startsWith('_m') || name.includes('.')) {
                matched = true;
                separator = '.';
                start = '_m';
            } else if (name.startsWith('gm') || name.includes(';')) {
                matched = true;
                separator = ';';
                start = 'gm';
            }
        }

        if (matched) {
            const parts = name.split(separator);
            const first = parts[0];
            if (first.startsWith(start) && !fields.includes(first)) {
                fields.push(first);
            }
            // 与字段同一套分隔符，第二段是 funcname；sename 和匹配前缀之前的节点都不管。
            const funcname = parts[1];
            if (funcname && !IGNORED_METHODS.includes(funcname) && !methods.includes(funcname)) {
                methods.push(funcname);
            }
        }
    }

    return { fields, methods, matched };
}

function parsePrefabFields(text) {
    const names = orderedRectNames(parsePrefabText(text));
    return extractFields(names);
}

module.exports = {
    parsePrefabFields,
    // 便于单独测试
    parsePrefabText,
    orderedRectNames,
    extractFields,
};
