'use strict';

const path = require('path');

// 扫描当前 Lua 文件里的类注解，建立：
//   ---@class 类名 [: 父类]
//   --pfb: prefab 路径（前面的 - 和空格数量不限）
// 并找出光标所在函数对应的类。

const CLASS_RE = /^\s*---@class\s+(?:\((?:partial|exact)\)\s+)?([A-Za-z_][\w.]*)\s*(?::\s*(.*?))?\s*$/;
const PFB_RE = /^\s*-[\s-]*pfb\s*:\s*(.+?)\s*$/;
const FIELD_RE = /^\s*---@field\s+(?:\[\s*["']?([^\]"']+)["']?\s*\]|([A-Za-z_][\w]*))/;
const DECL_RE = /^\s*(?:local\s+)?([A-Za-z_][\w.]*)\s*=\s*(?:class|classRedPoint)\s*\(\s*["']([^"']*)["']\s*(?:,\s*(.*?))?\s*\)/;
const ASSIGN_RE = /^\s*(?:local\s+)?([A-Za-z_][\w.]*)\s*=/;
const FUNC_RE = /^\s*function\s+([A-Za-z_][\w.]*)\s*[.:]\s*([A-Za-z_]\w*)\s*\(/;
const FUNC_ASSIGN_RE = /^\s*([A-Za-z_][\w.]*)\s*[.:]\s*([A-Za-z_]\w*)\s*=\s*function\s*\(/;
const PLAIN_FUNC_RE = /^\s*(?:local\s+)?function\s+[A-Za-z_]/;

function parseParentList(raw) {
    if (!raw) {
        return [];
    }
    const out = [];
    for (let part of raw.split(',')) {
        part = part.trim().replace(/^LuaClass\./, '');
        if (part && /^[A-Za-z_][\w.]*$/.test(part) && !out.includes(part)) {
            out.push(part);
        }
    }
    return out;
}

function scanDocument(text) {
    const lines = text.split(/\r?\n/);
    const classes = new Map();
    const receiverToClass = new Map();
    let current = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        const classMatch = CLASS_RE.exec(line);
        if (classMatch) {
            const name = classMatch[1];
            current = {
                name,
                parents: parseParentList(classMatch[2]),
                pfb: null,
                fields: new Set(),
                line: i,
                receiver: null,
            };
            classes.set(name, current);
            continue;
        }

        if (!current) {
            continue;
        }

        const pfbMatch = PFB_RE.exec(line);
        if (pfbMatch) {
            if (!current.pfb) {
                current.pfb = pfbMatch[1].trim();
            }
            continue;
        }

        const fieldMatch = FIELD_RE.exec(line);
        if (fieldMatch) {
            current.fields.add(fieldMatch[1] || fieldMatch[2]);
            continue;
        }

        if (/^\s*---@/.test(line) || /^\s*--/.test(line) || /^\s*$/.test(line)) {
            continue;
        }

        // 类声明的第一行代码，注解块到此结束。
        const declMatch = DECL_RE.exec(line);
        if (declMatch) {
            for (const parent of parseParentList(declMatch[3])) {
                if (!current.parents.includes(parent)) {
                    current.parents.push(parent);
                }
            }
            receiverToClass.set(declMatch[1], current.name);
            current.receiver = declMatch[1];
        } else {
            const assignMatch = ASSIGN_RE.exec(line);
            if (assignMatch) {
                receiverToClass.set(assignMatch[1], current.name);
                current.receiver = assignMatch[1];
            }
        }
        current = null;
    }

    // 第二遍收集当前文件里已定义的类方法，供 pfb 方法补全去重。
    // 项目里只有 `function Class:Name()` 这种定义，`Class.Name = function()` 不处理。
    const methods = new Map(); // 类名 -> Set(方法名)
    for (const line of lines) {
        const m = FUNC_RE.exec(line);
        if (!m) {
            continue;
        }
        const receiver = m[1];
        const className = classes.has(receiver) ? receiver : receiverToClass.get(receiver);
        if (!className || !classes.has(className)) {
            continue;
        }
        let names = methods.get(className);
        if (!names) {
            names = new Set();
            methods.set(className, names);
        }
        names.add(m[2]);
    }

    return { lines, classes, receiverToClass, methods };
}

function indentOf(text) {
    const m = /^[ \t]*/.exec(text);
    return m ? m[0].length : 0;
}

// 找光标所在的 `function 接收者:方法`。跳过嵌套的无接收者 function，
// 顶层无接收者的 function 则直接返回 null。
function findReceiver(lines, line) {
    const cursorIndent = indentOf(lines[line] || '');
    for (let i = line; i >= 0; i--) {
        const text = lines[i];
        const m = FUNC_RE.exec(text) || FUNC_ASSIGN_RE.exec(text);
        if (m) {
            if (indentOf(text) <= cursorIndent) {
                return m[1];
            }
            continue;
        }
        if (PLAIN_FUNC_RE.test(text) && indentOf(text) === 0) {
            return null;
        }
    }
    return null;
}

function classByReceiver(scan, receiver) {
    if (!receiver) {
        return null;
    }
    if (scan.classes.has(receiver)) {
        return scan.classes.get(receiver);
    }
    const className = scan.receiverToClass.get(receiver);
    if (className && scan.classes.has(className)) {
        return scan.classes.get(className);
    }
    return null;
}

function classAt(scan, line) {
    return classByReceiver(scan, findReceiver(scan.lines, line));
}

const BLOCK_WORD_RE = /\b(function|if|do|repeat|end|until)\b/g;

// 去掉行注释和引号字符串，避免里面的关键字影响块深度判断。
function stripLuaLine(line) {
    let out = '';
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === '\\') {
                i++;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '-' && line[i + 1] === '-') {
            break;
        }
        out += ch;
    }
    return out;
}

function blockDelta(line) {
    let delta = 0;
    for (const m of stripLuaLine(line).matchAll(BLOCK_WORD_RE)) {
        delta += m[1] === 'end' || m[1] === 'until' ? -1 : 1;
    }
    return delta;
}

// 从 cursorLine 往后找能放顶层方法定义的行：在块内就退到块结束行，否则用当前行。
function insertionLineAfter(lines, cursorLine) {
    let depth = 0;
    for (let i = 0; i <= cursorLine && i < lines.length; i++) {
        depth += blockDelta(lines[i]);
    }
    if (depth > 0) {
        for (let i = cursorLine + 1; i < lines.length; i++) {
            depth += blockDelta(lines[i]);
            if (depth <= 0) {
                return i;
            }
        }
        return lines.length - 1;
    }
    return cursorLine;
}

// ---@class 注解块之后的第一行代码，也就是类的声明行。
function classDeclarationLine(lines, classLine) {
    for (let i = classLine + 1; i < lines.length; i++) {
        if (!/^\s*(?:---@|--|$)/.test(lines[i])) {
            return i;
        }
    }
    return classLine;
}

function normalizePfbPath(raw) {
    return String(raw)
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\.prefab$/i, '');
}

// 从 prefab 根目录里截出 Unity 工程根（Assets 的上一级）。
function deriveUnityRoot(prefabRootPath) {
    const normalized = String(prefabRootPath).replace(/\\/g, '/');
    const idx = normalized.toLowerCase().indexOf('/assets/');
    if (idx < 0) {
        return null;
    }
    return normalized.slice(0, idx);
}

// config: { root, unityRoot }
// --pfb: 支持相对 prefabRoot 的路径，也支持 Assets/... 的 Unity 资源路径，
// 两者都可以带 .prefab 后缀。
function resolvePrefabFile(config, raw) {
    const p = normalizePfbPath(raw);
    if (!p) {
        return null;
    }
    if (path.isAbsolute(p)) {
        return p + '.prefab';
    }
    if (/^Assets\//i.test(p)) {
        if (!config || !config.unityRoot) {
            return null;
        }
        return path.join(config.unityRoot, p + '.prefab');
    }
    if (!config || !config.root) {
        return null;
    }
    return path.join(config.root, p + '.prefab');
}

module.exports = {
    scanDocument,
    classAt,
    classByReceiver,
    blockDelta,
    insertionLineAfter,
    classDeclarationLine,
    normalizePfbPath,
    deriveUnityRoot,
    resolvePrefabFile,
    // 便于单独测试
    findReceiver,
    parseParentList,
};
