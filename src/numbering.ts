import type {KanbanState} from './ports';
import {requireValue} from './rules';
import {isRecurringTask} from './contracts/references';
import {kanbanTaskType} from './contracts/task-type';

export const boardCounterKey = 'counter/board';
export const boardNumberKey = (number: number): string => `reference/board/${number}`;
export function counter(raw: string | null): number {
    requireValue(raw === null || /^(0|[1-9]\d*)$/.test(raw), 'INVALID_NUMBER_COUNTER');
    const value = raw === null ? 0 : Number(raw);
    requireValue(Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER, 'INVALID_NUMBER_COUNTER'); return value;
}
export function storedBoardNumber(raw: string | null): number | undefined {
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw), number = (parsed.layout === 2 ? parsed.state?.board : parsed.board)?.number;
    if (number !== undefined) requireValue(Number.isSafeInteger(number) && number > 0, 'INVALID_NUMBERING'); return number;
}
export function patchBoardNumber(raw: string, number: number): string {
    const parsed = JSON.parse(raw); parsed.state.board.number = number; return JSON.stringify(parsed);
}
/** Counters and identities live in the board commit, including drafts and archived items. */
export function numberEntities(state: KanbanState): void {
    const high = state.numbering ??= {item: 0, log: 0, decision: 0};
    for (const kind of ['log', 'decision'] as const) high[kind] = assign((state.records ?? []).filter(record => record.kind === kind), high[kind]);
    const items = [...state.board.items, ...(state.archiveIndex ?? []), ...(state.archiveWrites ?? []).flatMap(write => write.value ? [write.value.item] : [])];
    for (const item of items) if (isRecurringTask(item)) item.recurring = true;
    high.item = assignItems(items, (state.records ?? []).filter(record => record.kind === 'decision'), high.item);
}
function assignItems(
    rows: Array<import('./contracts').KanbanItem | import('./contracts').KanbanItemSummary>,
    decisions: Array<import('./contracts').KanbanProjectRecord>,
    high: number,
): number {
    counter(String(high));
    const used = new Map<string, string>(), known = new Map<string, {number: number; subNumber?: number}>();
    const rootUsed = new Set<number>(), maxSub = new Map<number, number>();
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const row of rows) if (row.number !== undefined) {
        const key = `${row.number}#${row.subNumber ?? 0}`;
        requireValue(Number.isSafeInteger(row.number) && row.number > 0
            && (row.subNumber === undefined || Number.isSafeInteger(row.subNumber) && row.subNumber > 0)
            && (!used.has(key) || used.get(key) === row.id)
            && (!known.has(row.id) || known.get(row.id)!.number === row.number && known.get(row.id)!.subNumber === row.subNumber), 'INVALID_NUMBERING');
        used.set(key, row.id); known.set(row.id, {number: row.number, subNumber: row.subNumber});
        if (row.subNumber === undefined) rootUsed.add(row.number);
        else maxSub.set(row.number, Math.max(maxSub.get(row.number) ?? 0, row.subNumber));
        high = Math.max(high, row.number);
    }
    const nextRoot = () => {
        do { requireValue(high < Number.MAX_SAFE_INTEGER, 'NUMBER_COUNTER_EXHAUSTED'); high++; } while (rootUsed.has(high));
        rootUsed.add(high); return high;
    };
    for (const row of rows) if (row.number === undefined && !row.planning?.parentId) {
        if (known.has(row.id)) { const v = known.get(row.id)!; row.number = v.number; row.subNumber = v.subNumber; continue; }
        const linked = kanbanTaskType(row) === 'coordination' ? decisions.find(rec => rec.itemIds.includes(row.id)
            || row.externalRefs?.some(ref => ref.system === 'nestos-decision-run' && rec.externalRefs?.some(r => r.system === ref.system && r.id === ref.id))) : undefined;
        const linkedNumber = linked?.number;
        let assigned: number;
        if (linkedNumber !== undefined && !rootUsed.has(linkedNumber)) {
            assigned = linkedNumber; rootUsed.add(assigned); high = Math.max(high, assigned);
        } else {
            assigned = nextRoot();
        }
        row.number = assigned;
        known.set(row.id, {number: assigned});
    }
    for (const row of rows) if (row.number === undefined) {
        if (known.has(row.id)) { const v = known.get(row.id)!; row.number = v.number; row.subNumber = v.subNumber; continue; }
        const parent = row.planning?.parentId ? byId.get(row.planning.parentId) : undefined;
        if (parent?.number !== undefined) {
            row.number = parent.number;
            const nextSub = (maxSub.get(parent.number) ?? 0) + 1;
            maxSub.set(parent.number, nextSub);
            row.subNumber = nextSub;
        } else {
            row.number = nextRoot();
        }
        known.set(row.id, {number: row.number, subNumber: row.subNumber});
    }
    return high;
}
function assign(rows: Array<{id: string; number?: number}>, high: number): number {
    counter(String(high)); const used = new Map<number, string>(), known = new Map<string, number>();
    for (const row of rows) if (row.number !== undefined) {
        requireValue(Number.isSafeInteger(row.number) && row.number > 0 && (!used.has(row.number) || used.get(row.number) === row.id)
            && (!known.has(row.id) || known.get(row.id) === row.number), 'INVALID_NUMBERING');
        used.set(row.number, row.id); known.set(row.id, row.number); high = Math.max(high, row.number);
    }
    for (const row of rows) if (row.number === undefined) {
        if (!known.has(row.id)) {requireValue(high < Number.MAX_SAFE_INTEGER, 'NUMBER_COUNTER_EXHAUSTED'); known.set(row.id, ++high);}
        row.number = known.get(row.id)!;
    }
    return high;
}

export function allocateBoardNumber(raw: string | null, high: number): number {
    const known = storedBoardNumber(raw); if (known !== undefined) return known;
    requireValue(high < Number.MAX_SAFE_INTEGER, 'NUMBER_COUNTER_EXHAUSTED'); return high + 1;
}

/** Allocate within the board transaction, including retained and archived identities. */
export function allocateTaskId(state: KanbanState): string {
    const taken = new Set([...state.board.items, ...state.archiveIndex ?? []].map(item => item.id));
    let number = state.numbering!.item, id: string;
    do {
        requireValue(number < Number.MAX_SAFE_INTEGER, 'NUMBER_COUNTER_EXHAUSTED');
        id = 'task-' + String(++number).padStart(3, '0');
    } while (taken.has(id));
    state.numbering!.item = number - 1;
    return id;
}
