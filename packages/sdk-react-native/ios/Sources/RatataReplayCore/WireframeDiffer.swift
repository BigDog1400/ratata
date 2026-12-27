import Foundation

/// Per-window wireframe differ producing `Keyframe (0x01)` and minimal `DeltaFrame (0x02)` records.
/// Strictly enforces:
/// - `remove -> add -> update` application semantics.
/// - Minimal `CHG_*` masks and `CHG_FLAGS` clearing whenever optional attributes disappear.
/// - Hard privacy re-checks (`masked => text == nil`, `WIN_FLAG_SECURE => nodes = []`).
public final class WireframeDiffer {
    private struct WindowMeta: Equatable {
        let winFlags: UInt8
        let x: Int32
        let y: Int32
        let w: UInt32
        let h: UInt32
        let dimAlpha: UInt8
    }

    private struct BaselineNode {
        var node: WireframeNode
        var textValue: String?
        var testIdValue: String?
    }

    private struct WindowBaseline {
        var meta: WindowMeta
        var nodes: [UInt32: BaselineNode]
    }

    private var baselines: [UInt32: WindowBaseline] = [:]
    private var lastWindowOrder: [UInt32] = []
    private var hasBaseline: Bool = false
    private var lastKeyframeTsMs: UInt64 = 0
    public let periodicKeyframeIntervalMs: UInt64

    public init(periodicKeyframeIntervalMs: UInt64 = 30_000) {
        self.periodicKeyframeIntervalMs = periodicKeyframeIntervalMs
    }

    /// Resets all cached window baselines (e.g., on memory warning or session/window switch).
    public func reset() {
        baselines.removeAll(keepingCapacity: false)
        lastWindowOrder.removeAll(keepingCapacity: false)
        hasBaseline = false
        lastKeyframeTsMs = 0
    }

    /// Sanitizes window snapshots defensively for wire privacy invariants before emitting.
    private static func enforcePrivacy(_ windows: [WindowSnapshot]) -> [WindowSnapshot] {
        return windows.map { win in
            if (win.winFlags & RtrpConstants.winFlagSecure) != 0 {
                return WindowSnapshot(
                    winId: win.winId,
                    winFlags: win.winFlags,
                    x: win.x,
                    y: win.y,
                    w: win.w,
                    h: win.h,
                    dimAlpha: win.dimAlpha,
                    nodes: []
                )
            }
            let safeNodes = win.nodes.map { node -> WireframeNode in
                if node.masked && node.text != nil {
                    var copy = node
                    copy.text = nil
                    return copy
                }
                return node
            }
            return WindowSnapshot(
                winId: win.winId,
                winFlags: win.winFlags,
                x: win.x,
                y: win.y,
                w: win.w,
                h: win.h,
                dimAlpha: win.dimAlpha,
                nodes: safeNodes
            )
        }
    }

    /// Computes minimal `NodeUpdate` from `prev` to `curr`, or returns `nil` if identical.
    /// Optional resolved string parameters prevent cross-chunk chunk-local SID aliasing when string tables reset.
    public static func diffNode(
        prev: WireframeNode,
        curr: WireframeNode,
        prevTextValue: String? = nil,
        currTextValue: String? = nil,
        prevTestIdValue: String? = nil,
        currTestIdValue: String? = nil
    ) -> NodeUpdate? {
        let textValueChanged = prevTextValue != currTextValue
        let testIdValueChanged = prevTestIdValue != currTestIdValue
        if prev == curr && !textValueChanged && !testIdValueChanged {
            return nil
        }
        var safeCurr = curr
        if safeCurr.masked && safeCurr.text != nil {
            safeCurr.text = nil
        }

        let prevFlags = prev.flagsU16()
        let currFlags = safeCurr.flagsU16()
        let flagsChanged = prevFlags != currFlags

        let parentId: UInt32? = (prev.parentId != safeCurr.parentId) ? safeCurr.parentId : nil
        let kind: NodeKind? = (prev.kind != safeCurr.kind) ? safeCurr.kind : nil
        let flags: UInt16? = flagsChanged ? currFlags : nil
        let pos: NodePos? = (prev.x != safeCurr.x || prev.y != safeCurr.y)
            ? NodePos(x: safeCurr.x, y: safeCurr.y)
            : nil
        let size: NodeSize? = (prev.w != safeCurr.w || prev.h != safeCurr.h)
            ? NodeSize(w: safeCurr.w, h: safeCurr.h)
            : nil

        // Optional fields: emit when value changed and is non-nil.
        // When cleared (was non-nil, now nil), `flagsChanged == true` clears the NODE_FLAG_HAS_* bit!
        let bgRgba: UInt32? = (prev.bgRgba != safeCurr.bgRgba) ? safeCurr.bgRgba : nil
        let fgRgba: UInt32? = (prev.fgRgba != safeCurr.fgRgba) ? safeCurr.fgRgba : nil
        let border: NodeBorder? = (prev.border != safeCurr.border) ? safeCurr.border : nil
        let radiusDp: UInt8? = (prev.radiusDp != safeCurr.radiusDp) ? safeCurr.radiusDp : nil
        let opacity: UInt8? = (prev.opacity != safeCurr.opacity) ? safeCurr.opacity : nil
        let textChanged = (prev.text != safeCurr.text) || textValueChanged
        let text: NodeText? = (textChanged && !safeCurr.masked) ? safeCurr.text : nil
        let scroll: NodeScroll? = (prev.scroll != safeCurr.scroll) ? safeCurr.scroll : nil
        let testIdChanged = (prev.testIdSid != safeCurr.testIdSid) || testIdValueChanged
        let testIdSid: UInt32? = testIdChanged ? safeCurr.testIdSid : nil
        let maskReason: MaskReason? = (prev.maskReason != safeCurr.maskReason) ? safeCurr.maskReason : nil

        let upd = NodeUpdate(
            nodeId: safeCurr.nodeId,
            parentId: parentId,
            kind: kind,
            flags: flags,
            pos: pos,
            size: size,
            bgRgba: bgRgba,
            fgRgba: fgRgba,
            border: border,
            radiusDp: radiusDp,
            opacity: opacity,
            text: text,
            scroll: scroll,
            testIdSid: testIdSid,
            maskReason: maskReason
        )
        return upd.changedMask() == 0 ? nil : upd
    }

    private static func makeBaselineNode(
        _ node: WireframeNode,
        resolveSid: ((UInt32) -> String)?
    ) -> BaselineNode {
        let textVal: String? = resolveSid.flatMap { resolver in
            node.text.map { resolver($0.textSid) }
        }
        let testIdVal: String? = resolveSid.flatMap { resolver in
            node.testIdSid.map { resolver($0) }
        }
        return BaselineNode(node: node, textValue: textVal, testIdValue: testIdVal)
    }

    /// Produces either a `Keyframe` or zero or more `DeltaFrame` records for the given window snapshots.
    /// Returns `(records, isKeyframe)`.
    public func diff(
        windows rawWindows: [WindowSnapshot],
        timestampMs: UInt64 = 0,
        deltaTsMs: UInt64 = 0,
        forceKeyframe: Bool = false,
        resolveSid: ((UInt32) -> String)? = nil
    ) -> (records: [RtrpRecord], isKeyframe: Bool) {
        let windows = Self.enforcePrivacy(rawWindows)
        let currentOrder = windows.map { $0.winId }

        var needKeyframe = forceKeyframe || !hasBaseline
        if !needKeyframe && periodicKeyframeIntervalMs > 0 && timestampMs > lastKeyframeTsMs &&
            (timestampMs - lastKeyframeTsMs) >= periodicKeyframeIntervalMs {
            needKeyframe = true
        }
        if !needKeyframe && currentOrder != lastWindowOrder {
            needKeyframe = true
        }

        if !needKeyframe {
            for win in windows {
                let meta = WindowMeta(
                    winFlags: win.winFlags, x: win.x, y: win.y, w: win.w, h: win.h, dimAlpha: win.dimAlpha
                )
                guard let prevWin = baselines[win.winId], prevWin.meta == meta else {
                    needKeyframe = true
                    break
                }
            }
        }

        if !needKeyframe {
            var deltaRecords = [RtrpRecord]()
            var totalMutations = 0
            var totalNodes = 0
            var nextBaselines = baselines

            for win in windows {
                let isSecure = (win.winFlags & RtrpConstants.winFlagSecure) != 0
                if isSecure {
                    nextBaselines[win.winId]?.nodes = [:]
                    continue
                }

                let prevMap = baselines[win.winId]?.nodes ?? [:]
                var currMap = [UInt32: BaselineNode](minimumCapacity: win.nodes.count)
                var addedNodes = [WireframeNode]()
                var updatedNodes = [NodeUpdate]()

                for node in win.nodes {
                    let currEntry = Self.makeBaselineNode(node, resolveSid: resolveSid)
                    currMap[node.nodeId] = currEntry
                    if let prevEntry = prevMap[node.nodeId] {
                        if let upd = Self.diffNode(
                            prev: prevEntry.node,
                            curr: currEntry.node,
                            prevTextValue: prevEntry.textValue,
                            currTextValue: currEntry.textValue,
                            prevTestIdValue: prevEntry.testIdValue,
                            currTestIdValue: currEntry.testIdValue
                        ) {
                            updatedNodes.append(upd)
                        }
                    } else {
                        addedNodes.append(node)
                    }
                }

                var removedIds = [UInt32]()
                for prevId in prevMap.keys where currMap[prevId] == nil {
                    removedIds.append(prevId)
                }
                removedIds.sort()

                totalNodes += max(win.nodes.count, prevMap.count)
                totalMutations += removedIds.count + addedNodes.count + updatedNodes.count

                if !removedIds.isEmpty || !addedNodes.isEmpty || !updatedNodes.isEmpty {
                    deltaRecords.append(RtrpRecord(
                        deltaTsMs: deltaTsMs,
                        payload: .deltaFrame(
                            winId: win.winId,
                            removedIds: removedIds,
                            addedNodes: addedNodes,
                            updatedNodes: updatedNodes
                        )
                    ))
                }
                nextBaselines[win.winId]?.nodes = currMap
            }

            // If delta touches > 60% of the tree, emit a clean Keyframe instead.
            if totalNodes > 0 && totalMutations * 10 > totalNodes * 6 {
                needKeyframe = true
            } else {
                baselines = nextBaselines
                return (deltaRecords, false)
            }
        }

        // Emit Keyframe and refresh baseline
        var newBaselines = [UInt32: WindowBaseline](minimumCapacity: windows.count)
        for win in windows {
            let meta = WindowMeta(
                winFlags: win.winFlags, x: win.x, y: win.y, w: win.w, h: win.h, dimAlpha: win.dimAlpha
            )
            var nodeMap = [UInt32: BaselineNode](minimumCapacity: win.nodes.count)
            for node in win.nodes {
                nodeMap[node.nodeId] = Self.makeBaselineNode(node, resolveSid: resolveSid)
            }
            newBaselines[win.winId] = WindowBaseline(meta: meta, nodes: nodeMap)
        }
        baselines = newBaselines
        lastWindowOrder = currentOrder
        hasBaseline = true
        lastKeyframeTsMs = timestampMs

        return ([RtrpRecord(deltaTsMs: deltaTsMs, payload: .keyframe(windows: windows))], true)
    }

    /// Applies a `Keyframe` or `DeltaFrame` payload to a reconstructed window state dictionary (for verification/playback).
    public static func apply(payload: RecordPayload, to state: inout [UInt32: WindowSnapshot]) {
        switch payload {
        case .keyframe(let windows):
            state.removeAll(keepingCapacity: true)
            for win in windows {
                state[win.winId] = win
            }

        case .deltaFrame(let winId, let removedIds, let addedNodes, let updatedNodes):
            guard var win = state[winId] else { return }
            var nodeMap = [UInt32: WireframeNode](minimumCapacity: win.nodes.count)
            for node in win.nodes {
                nodeMap[node.nodeId] = node
            }
            // Exact protocol order: (1) remove -> (2) add -> (3) update
            for id in removedIds {
                nodeMap.removeValue(forKey: id)
            }
            for node in addedNodes {
                nodeMap[node.nodeId] = node
            }
            for upd in updatedNodes {
                guard var node = nodeMap[upd.nodeId] else { continue }
                if let p = upd.parentId { node.parentId = p }
                if let k = upd.kind { node.kind = k }
                if let f = upd.flags {
                    node.visible = (f & RtrpConstants.nodeFlagVisible) != 0
                    node.masked = (f & RtrpConstants.nodeFlagMasked) != 0
                    node.clipped = (f & RtrpConstants.nodeFlagClipped) != 0
                    node.clickable = (f & RtrpConstants.nodeFlagClickable) != 0
                    node.focused = (f & RtrpConstants.nodeFlagFocused) != 0
                    node.checked = (f & RtrpConstants.nodeFlagChecked) != 0
                    node.disabled = (f & RtrpConstants.nodeFlagDisabled) != 0
                    if (f & RtrpConstants.nodeFlagHasBg) == 0 { node.bgRgba = nil }
                    if (f & RtrpConstants.nodeFlagHasFg) == 0 { node.fgRgba = nil }
                    if (f & RtrpConstants.nodeFlagHasBorder) == 0 { node.border = nil }
                    if (f & RtrpConstants.nodeFlagHasRadius) == 0 { node.radiusDp = nil }
                    if (f & RtrpConstants.nodeFlagOpacityLt1) == 0 { node.opacity = nil }
                    if (f & RtrpConstants.nodeFlagHasText) == 0 { node.text = nil }
                    if (f & RtrpConstants.nodeFlagHasScroll) == 0 { node.scroll = nil }
                    if (f & RtrpConstants.nodeFlagHasTestId) == 0 { node.testIdSid = nil }
                    if (f & RtrpConstants.nodeFlagHasMaskReason) == 0 { node.maskReason = nil }
                }
                if let pos = upd.pos { node.x = pos.x; node.y = pos.y }
                if let size = upd.size { node.w = size.w; node.h = size.h }
                if let bg = upd.bgRgba { node.bgRgba = bg }
                if let fg = upd.fgRgba { node.fgRgba = fg }
                if let border = upd.border { node.border = border }
                if let radius = upd.radiusDp { node.radiusDp = radius }
                if let opacity = upd.opacity { node.opacity = opacity }
                if let text = upd.text { node.text = text }
                if let scroll = upd.scroll { node.scroll = scroll }
                if let testId = upd.testIdSid { node.testIdSid = testId }
                if let reason = upd.maskReason { node.maskReason = reason }
                nodeMap[upd.nodeId] = node
            }
            win.nodes = nodeMap.values.sorted { $0.nodeId < $1.nodeId }
            state[winId] = win

        default:
            break
        }
    }
}
