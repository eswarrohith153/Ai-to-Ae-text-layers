/*
    AI to AE Text Layers  -  v1.1.0
    ------------------------------------------------------------------
    Recreates Illustrator text as native, editable After Effects text
    layers, in the exact position, with the original styling.

    HOW IT WORKS
    After Effects cannot read text from an imported .ai layer: to AE it
    is just vector artwork (footage). So this script asks Illustrator to
    open the same .ai file (via BridgeTalk), read every text frame
    (content, fonts, colours, paragraph settings, transforms) and measure
    its exact glyph outline. Back in AE, each text layer is built, its
    rendered bounds are measured, and it is snapped onto the Illustrator
    glyph bounds so the two line up.

    If Illustrator can't be reached, use "Save Illustrator Exporter...",
    run that script in Illustrator once, and the data file it writes next
    to your .ai file is picked up automatically.

    INSTALL
    - Copy this file to After Effects' "Scripts/ScriptUI Panels" folder
      and open it from the Window menu (dockable panel), or
    - Run it once via File > Scripts > Run Script File...
    - Enable Preferences > Scripting & Expressions >
      "Allow Scripts to Write Files and Access Network".

    Tested API targets: After Effects 2018+ (mixed styles in one layer
    need AE 24.3+), Illustrator CS6+.
*/

(function AI2AE_TextLayers(thisObj) {

    var SCRIPT_NAME = "AI to AE Text Layers";
    var VERSION = "1.1.0";
    var DATA_EXT = ".aetext.json";

    // =====================================================================
    //  ILLUSTRATOR SIDE
    //  This function is serialised and executed inside Illustrator.
    //  It must stay fully self-contained (no references to outer scope).
    // =====================================================================
    function AI2AE_extract(p) {
        var out = {
            ok: false, tool: "AI2AE", version: 1, error: "",
            docName: "", scaleFactor: 1, yUp: true,
            artboards: [], frames: [], warnings: [], skippedHidden: 0
        };
        var curWarn = null;
        // No backslash escapes anywhere in this function: After Effects
        // re-writes the code when sending it to Illustrator and drops them.
        var BS = String.fromCharCode(92), QT = String.fromCharCode(34);
        var CR = String.fromCharCode(13), LF = String.fromCharCode(10), ETX = String.fromCharCode(3);
        function isWS(ch) { var k = ch.charCodeAt(0); return k == 32 || k == 9 || k == 10 || k == 13 || k == 160; }
        function tidy(str) {
            str = String(str);
            var o = "", sp = false;
            for (var i = 0; i < str.length; i++) {
                var ch = str.charAt(i);
                if (isWS(ch)) { sp = o.length > 0; } else { if (sp) o += " "; o += ch; sp = false; }
            }
            return o;
        }
        function oneLine(str) { return String(str).split(CR).join(" ").split(LF).join(" ").split(ETX).join(" "); }

        function warn(msg) {
            var list = curWarn || out.warnings;
            for (var i = 0; i < list.length; i++) { if (list[i] == msg) return; }
            list.push(msg);
        }
        function q(s) {
            s = String(s);
            var o = '"';
            for (var i = 0; i < s.length; i++) {
                var c = s.charCodeAt(i);
                if (c == 34) o += BS + QT;
                else if (c == 92) o += BS + BS;
                else if (c < 32 || c > 126) { var h = c.toString(16); while (h.length < 4) h = "0" + h; o += BS + "u" + h; }
                else o += s.charAt(i);
            }
            return o + '"';
        }
        function J(v) {
            if (v === null || v === undefined) return "null";
            var t = typeof v;
            if (t == "number") return isFinite(v) ? String(v) : "null";
            if (t == "boolean") return v ? "true" : "false";
            if (t == "string") return q(v);
            if (v instanceof Array) {
                var a = [];
                for (var i = 0; i < v.length; i++) a.push(J(v[i]));
                return "[" + a.join(",") + "]";
            }
            var parts = [];
            for (var k in v) { if (v.hasOwnProperty(k)) parts.push(q(k) + ":" + J(v[k])); }
            return "{" + parts.join(",") + "}";
        }
        function num(v, d) { return (typeof v == "number" && isFinite(v)) ? v : d; }
        function inArr(arr, v) { for (var i = 0; i < arr.length; i++) { if (arr[i] == v) return true; } return false; }
        function clone(o) { var r = {}; for (var k in o) { if (o.hasOwnProperty(k)) r[k] = o[k]; } return r; }
        function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

        function rgbConv(space, vals) {
            try {
                var r = app.convertSampleColor(space, vals, ImageColorSpace.RGB, ColorConvertPurpose.defaultpurpose);
                return [clamp01(r[0] / 255), clamp01(r[1] / 255), clamp01(r[2] / 255)];
            } catch (e) { return null; }
        }
        function col(c) {
            if (!c) return null;
            var t;
            try { t = c.typename; } catch (e) { return null; }
            if (t == "NoColor") return null;
            if (t == "RGBColor") return [c.red / 255, c.green / 255, c.blue / 255];
            if (t == "GrayColor") { var g = 1 - c.gray / 100; return [g, g, g]; }
            if (t == "CMYKColor") {
                var r = rgbConv(ImageColorSpace.CMYK, [c.cyan, c.magenta, c.yellow, c.black]);
                if (r) return r;
                var k = c.black / 100;
                return [(1 - c.cyan / 100) * (1 - k), (1 - c.magenta / 100) * (1 - k), (1 - c.yellow / 100) * (1 - k)];
            }
            if (t == "LabColor") {
                var l = rgbConv(ImageColorSpace.LAB, [c.l, c.a, c.b]);
                if (l) return l;
                warn("A Lab colour could not be converted; black was used.");
                return [0, 0, 0];
            }
            if (t == "SpotColor") {
                var base = null;
                try { base = col(c.spot.color); } catch (e1) {}
                if (!base) base = [0, 0, 0];
                var tint = num(c.tint, 100) / 100;
                return [1 - tint * (1 - base[0]), 1 - tint * (1 - base[1]), 1 - tint * (1 - base[2])];
            }
            if (t == "GradientColor") {
                warn("Gradient text fill: the first gradient colour was used.");
                try { return col(c.gradient.gradientStops[0].color); } catch (e2) { return [0, 0, 0]; }
            }
            if (t == "PatternColor") { warn("Pattern text fill isn't supported in AE; black was used."); return [0, 0, 0]; }
            return null;
        }

        function readChar(ca) {
            var s = {};
            try { var f = ca.textFont; s.font = f.name; s.family = f.family; s.style = f.style; }
            catch (e) { s.font = ""; s.family = ""; s.style = ""; }
            try { s.size = ca.size; } catch (e) { s.size = 12; }
            try { s.fill = col(ca.fillColor); } catch (e) { s.fill = [0, 0, 0]; }
            try { s.stroke = col(ca.strokeColor); } catch (e) { s.stroke = null; }
            s.strokeWeight = 0;
            try { if (s.stroke) s.strokeWeight = ca.strokeWeight; } catch (e) {}
            try { s.tracking = ca.tracking; } catch (e) { s.tracking = 0; }
            try { s.autoLeading = ca.autoLeading; } catch (e) { s.autoLeading = true; }
            try { s.leading = ca.leading; } catch (e) { s.leading = 0; }
            try { s.baselineShift = ca.baselineShift; } catch (e) { s.baselineShift = 0; }
            try { s.hScale = ca.horizontalScale; } catch (e) { s.hScale = 100; }
            try { s.vScale = ca.verticalScale; } catch (e) { s.vScale = 100; }
            s.caps = "normal";
            try {
                var cp = ca.capitalization;
                if (cp == FontCapsOption.ALLCAPS) s.caps = "all";
                else if (cp == FontCapsOption.SMALLCAPS) s.caps = "small";
                else if (cp == FontCapsOption.ALLSMALLCAPS) s.caps = "allsmall";
            } catch (e) {}
            s.pos = "normal";
            try {
                var bp = ca.baselinePosition;
                if (bp == FontBaselineOption.SUPERSCRIPT) s.pos = "super";
                else if (bp == FontBaselineOption.SUBSCRIPT) s.pos = "sub";
            } catch (e) {}
            s.kernType = "metrics";
            try {
                var km = ca.kerningMethod;
                if (km == AutoKernType.OPTICAL) s.kernType = "optical";
                else if (km == AutoKernType.NOAUTOKERN) s.kernType = "none";
            } catch (e) {}
            try { s.kerning = ca.kerning; } catch (e) { s.kerning = 0; }
            try { if (ca.underline) warn("Underline isn't available on AE text and was skipped."); } catch (e) {}
            try { if (ca.strikeThrough) warn("Strikethrough isn't available on AE text and was skipped."); } catch (e) {}
            try { if (ca.rotation) warn("Character rotation isn't available on AE text and was skipped."); } catch (e) {}
            return s;
        }

        function readPara(pa) {
            var r = { just: "left", spaceBefore: 0, spaceAfter: 0, firstIndent: 0, leftIndent: 0, rightIndent: 0, start: 0, len: 0 };
            try {
                var j = pa.justification;
                if (j == Justification.CENTER) r.just = "center";
                else if (j == Justification.RIGHT) r.just = "right";
                else if (j == Justification.FULLJUSTIFYLASTLINELEFT) r.just = "fullLeft";
                else if (j == Justification.FULLJUSTIFYLASTLINECENTER) r.just = "fullCenter";
                else if (j == Justification.FULLJUSTIFYLASTLINERIGHT) r.just = "fullRight";
                else if (j == Justification.FULLJUSTIFY) r.just = "fullAll";
            } catch (e) {}
            try { r.spaceBefore = num(pa.spaceBefore, 0); } catch (e) {}
            try { r.spaceAfter = num(pa.spaceAfter, 0); } catch (e) {}
            try { r.firstIndent = num(pa.firstLineIndent, 0); } catch (e) {}
            try { r.leftIndent = num(pa.leftIndent, 0); } catch (e) {}
            try { r.rightIndent = num(pa.rightIndent, 0); } catch (e) {}
            return r;
        }

        // Walk up from an item: top-level layer, visibility, combined opacity.
        function chain(it) {
            var info = { top: null, visible: true, opacity: 1, blend: false, path: [] };
            var o = it;
            while (o) {
                var tn;
                try { tn = o.typename; } catch (e) { break; }
                if (tn == "Document") break;
                // Names of every container above the text (layers, sublayers, groups)
                if (o !== it && (tn == "Layer" || tn == "GroupItem")) {
                    var cn = "";
                    try { cn = o.name; } catch (e) {}
                    if (!cn && tn == "GroupItem") cn = "<Group>";
                    info.path.unshift(cn);
                }
                var isTop = false;
                if (tn == "Layer") { try { isTop = (o.parent.typename == "Document"); } catch (e) {} }
                try {
                    if (tn == "Layer") {
                        if (!o.visible) info.visible = false;
                        try { if (o.isTemplate) info.visible = false; } catch (e2) {}
                    } else if (o.hidden) info.visible = false;
                } catch (e) {}
                // Top-level layer opacity is left to the AE layer that represents it.
                if (!isTop) {
                    try { info.opacity *= num(o.opacity, 100) / 100; } catch (e) {}
                    try { if (o.blendingMode != BlendModes.NORMAL) info.blend = true; } catch (e) {}
                } else info.top = o;
                o = o.parent;
            }
            return info;
        }

        function readFrame(tf, ch, topIdx) {
            var rec = {
                name: "", layerName: ch.top.name, layerIndex: topIdx, z: 0, kind: "point",
                text: "", paras: [], runs: [], wraps: [],
                anchor: null, matrix: [1, 0, 0, 1, 0, 0], opacity: ch.opacity,
                glyph: null, origin: null, box: null, warnings: []
            };
            curWarn = rec.warnings;
            try { rec.name = tf.name || ""; } catch (e) {}
            rec.path = ch.path;
            try { rec.contentName = tidy(oneLine(tf.contents)).substr(0, 80); } catch (e) { rec.contentName = ""; }
            try { rec.z = tf.absoluteZOrderPosition; } catch (e) {}
            try {
                if (tf.kind == TextType.AREATEXT) rec.kind = "area";
                else if (tf.kind == TextType.PATHTEXT) { rec.kind = "path"; warn("Text on a path is recreated as straight point text."); }
            } catch (e) {}
            try { if (tf.orientation == TextOrientation.VERTICAL) warn("Vertical text is recreated as horizontal text."); } catch (e) {}
            if (ch.blend) warn("A blending mode is used in Illustrator; the new layer uses Normal.");
            try { var m = tf.matrix; rec.matrix = [m.mValueA, m.mValueB, m.mValueC, m.mValueD, m.mValueTX, m.mValueTY]; } catch (e) {}
            try { rec.anchor = [tf.anchor[0], tf.anchor[1]]; } catch (e) {}

            // Line starts (area text) so line breaks can be kept exactly.
            var lineStarts = {};
            if (rec.kind == "area") {
                try {
                    var lines = tf.lines;
                    for (var li = 0; li < lines.length; li++) {
                        try { lineStarts[lines[li].characterOffset] = true; } catch (e1) {}
                    }
                } catch (e2) {}
            }

            var paras = null, np = 0;
            try { paras = tf.paragraphs; np = paras.length; } catch (e) { np = 0; }
            var lastSig = null, lastPara = null;
            for (var pi = 0; pi < np; pi++) {
                if (pi > 0) {
                    rec.text += CR;
                    if (rec.runs.length) rec.runs[rec.runs.length - 1].len += 1;
                }
                var para = null;
                try { para = paras[pi]; } catch (e) {}
                var pStart = rec.text.length;
                var pr = null;
                try { pr = readPara(para.paragraphAttributes); } catch (e) { pr = null; }
                var chars = null, nc = 0;
                try { chars = para.characters; nc = chars.length; } catch (e) { nc = 0; }
                for (var ci = 0; ci < nc; ci++) {
                    var chr, c = "";
                    try { chr = chars[ci]; c = chr.contents; } catch (e) { continue; }
                    if (!c) continue;
                    if (rec.kind == "area" && ci > 0) {
                        try {
                            if (lineStarts[chr.characterOffset]) {
                                var prev = rec.text.charAt(rec.text.length - 1);
                                if (prev != ETX && prev != LF && prev != CR) rec.wraps.push(rec.text.length);
                            }
                        } catch (e) {}
                    }
                    var st = readChar(chr.characterAttributes);
                    var sig = J(st);
                    if (sig === lastSig && rec.runs.length) rec.runs[rec.runs.length - 1].len += c.length;
                    else { rec.runs.push({ start: rec.text.length, len: c.length, s: st }); lastSig = sig; }
                    rec.text += c;
                }
                if (!pr) pr = lastPara ? clone(lastPara) : readPara(null);
                pr.start = pStart;
                pr.len = rec.text.length - pStart;
                rec.paras.push(pr);
                lastPara = pr;
            }

            // Fallback if the paragraph API failed.
            if (!rec.runs.length) {
                try { rec.text = String(tf.contents); } catch (e) { rec.text = ""; }
                var st0;
                try { st0 = readChar(tf.textRange.characterAttributes); } catch (e) { st0 = readChar(null); }
                rec.runs = [{ start: 0, len: rec.text.length, s: st0 }];
                var p0;
                try { p0 = readPara(tf.textRange.paragraphAttributes); } catch (e) { p0 = readPara(null); }
                p0.start = 0; p0.len = rec.text.length;
                rec.paras = [p0];
                rec.wraps = [];
            }
            curWarn = null;
            return rec;
        }

        function ctr(b) { return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; }

        // Exact glyph bounds in the text's own (un-rotated, un-scaled) space,
        // measured on an outlined duplicate in a scratch document.
        function geom(rec, tf, lay) {
            curWarn = rec.warnings;
            var dup = null, mk = null, og = null;
            try {
                dup = tf.duplicate(lay, ElementPlacement.PLACEATEND);
                var p0 = tf.position, p1 = dup.position;
                var D = [p0[0] - p1[0], p0[1] - p1[1]];
                mk = lay.pathItems.rectangle(p1[1], p1[0], 2, 2);
                var M = ctr(mk.geometricBounds);
                var a = rec.matrix[0], b = rec.matrix[1], c = rec.matrix[2], d = rec.matrix[3];
                var det = a * d - b * c;
                if (Math.abs(det) < 1e-9) throw new Error("the text is scaled to zero");
                var ident = (Math.abs(a - 1) + Math.abs(b) + Math.abs(c) + Math.abs(d - 1)) < 1e-6;
                if (!ident) {
                    var inv = app.getIdentityMatrix();
                    inv.mValueA = d / det; inv.mValueB = -b / det;
                    inv.mValueC = -c / det; inv.mValueD = a / det;
                    inv.mValueTX = 0; inv.mValueTY = 0;
                    dup.transform(inv, true, true, true, true, 100, Transformation.DOCUMENTORIGIN);
                    mk.transform(inv, true, true, true, true, 100, Transformation.DOCUMENTORIGIN);
                    var dm = dup.matrix;
                    var err = Math.abs(dm.mValueA - 1) + Math.abs(dm.mValueB) + Math.abs(dm.mValueC) + Math.abs(dm.mValueD - 1);
                    if (err > 1e-3) throw new Error("the rotation could not be undone for measuring");
                }
                var M2 = ctr(mk.geometricBounds);
                if (rec.kind == "area") {
                    try {
                        var tb = dup.textPath.geometricBounds;
                        rec.box = [Math.abs(tb[2] - tb[0]), Math.abs(tb[1] - tb[3])];
                    } catch (e) {}
                }
                og = dup.createOutline();
                dup = null;
                var n = 0;
                try { n = og.pageItems.length; } catch (e) {}
                if (n > 0) {
                    var gb = og.geometricBounds;
                    rec.glyph = { l: gb[0] - M2[0], t: gb[1] - M2[1], r: gb[2] - M2[0], b: gb[3] - M2[1] };
                    rec.origin = [M[0] + D[0], M[1] + D[1]];
                }
            } catch (e) {
                warn("Exact glyph measuring failed (" + e.message + "); the text anchor was used instead.");
                rec.glyph = null;
            }
            try { if (og) og.remove(); } catch (e) {}
            try { if (dup) dup.remove(); } catch (e) {}
            try { if (mk) mk.remove(); } catch (e) {}
            curWarn = null;
        }

        var prevCS = null, prevUIL = null, doc = null, opened = false, tmp = null;
        try { prevCS = app.coordinateSystem; } catch (e) {}
        try { prevUIL = app.userInteractionLevel; } catch (e) {}
        try {
            try { app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS; } catch (e) {}
            try { app.coordinateSystem = CoordinateSystem.DOCUMENTCOORDINATESYSTEM; } catch (e) {}

            // Try every form of the path: special characters (e.g. em dashes)
            // can arrive encoded differently between apps.
            var cands = [], f = null;
            if (p.path) cands.push(p.path);
            if (p.fsPath) cands.push(p.fsPath);
            if (p.path) { try { cands.push(decodeURI(p.path)); } catch (e) {} }
            if (p.fsPath) { try { cands.push(decodeURI(p.fsPath)); } catch (e) {} }
            for (var ci0 = 0; ci0 < cands.length; ci0++) {
                try { var tf0 = new File(cands[ci0]); if (tf0.exists) { f = tf0; break; } } catch (e) {}
            }
            if (!f) f = new File(cands.length ? cands[0] : "");
            for (var di = 0; di < app.documents.length; di++) {
                try {
                    var dfn = app.documents[di].fullName;
                    if (dfn.fsName == f.fsName || (p.fileName && decodeURI(dfn.name) == p.fileName && !f.exists)) { doc = app.documents[di]; break; }
                } catch (e) {}
            }
            if (!doc) {
                if (!f.exists) throw new Error("Illustrator can't find the file at " + f.fsName + " - is that path correct on this computer?");
                doc = app.open(f);
                opened = true;
            } else {
                try { if (!doc.saved) out.warnings.push("The file is open in Illustrator with unsaved changes - AE shows the saved version, so positions may not match until you save and reload the footage."); } catch (e) {}
            }
            out.docName = doc.name;
            try { out.scaleFactor = doc.scaleFactor || 1; } catch (e) {}
            if (out.scaleFactor != 1) out.warnings.push("This is a Large Canvas document (scale factor " + out.scaleFactor + "); coordinates may be off.");

            for (var ai = 0; ai < doc.artboards.length; ai++) {
                var r = doc.artboards[ai].artboardRect;
                out.artboards.push({ index: ai, name: doc.artboards[ai].name, rect: [r[0], r[1], r[2], r[3]] });
            }
            if (out.artboards.length) out.yUp = out.artboards[0].rect[1] > out.artboards[0].rect[3];

            // Top-level layer order (index 0 = top of the Layers panel)
            var tops = [];
            for (var tl = 0; tl < doc.layers.length; tl++) {
                var L = doc.layers[tl];
                var zz = -1;
                try { zz = L.zOrderPosition; } catch (e) {}
                tops.push({ name: L.name, z: zz });
            }
            function topIndex(Lr) {
                var z = -1;
                try { z = Lr.zOrderPosition; } catch (e) {}
                for (var i = 0; i < tops.length; i++) { if (tops[i].name == Lr.name && tops[i].z == z) return i; }
                for (var j = 0; j < tops.length; j++) { if (tops[j].name == Lr.name) return j; }
                return -1;
            }

            var list = [];
            var tfs = doc.textFrames;
            out.totalText = tfs.length;
            out.topLayers = [];
            for (var tn0 = 0; tn0 < tops.length; tn0++) out.topLayers.push(tops[tn0].name);
            for (var ti = 0; ti < tfs.length; ti++) {
                var tf = tfs[ti];
                var ch = chain(tf);
                if (!ch.top) continue;
                if (p.layerNames && !p.allFrames) {
                    // Requested names may be full paths ("Top / Sub / Item"): match on the top segment.
                    var topN = tidy(ch.top.name);
                    var hit = false;
                    for (var rn = 0; rn < p.layerNames.length && !hit; rn++) {
                        var req = tidy(p.layerNames[rn]);
                        var first = tidy(req.split("/")[0]);
                        if (req == topN || first == topN || req.indexOf(topN + " /") == 0 || req.indexOf(topN + "/") == 0) hit = true;
                    }
                    if (!hit) continue;
                }
                if (!ch.visible) { out.skippedHidden++; continue; }
                list.push({ tf: tf, rec: readFrame(tf, ch, topIndex(ch.top)) });
            }

            if (list.length) {
                tmp = app.documents.add(DocumentColorSpace.RGB, 2000, 2000);
                var lay = tmp.layers[0];
                for (var gi = 0; gi < list.length; gi++) geom(list[gi].rec, list[gi].tf, lay);
            }
            for (var oi = 0; oi < list.length; oi++) out.frames.push(list[oi].rec);
            out.ok = true;
        } catch (e) {
            out.ok = false;
            out.error = String(e.message || e) + (e.line ? " (line " + e.line + ")" : "");
        }
        try { if (tmp) tmp.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {}
        try { if (opened && doc) doc.close(SaveOptions.DONOTSAVECHANGES); else if (doc) app.activeDocument = doc; } catch (e) {}
        try { if (prevCS !== null) app.coordinateSystem = prevCS; } catch (e) {}
        try { if (prevUIL !== null) app.userInteractionLevel = prevUIL; } catch (e) {}
        return J(out);
    }

    // =====================================================================
    //  AFTER EFFECTS SIDE
    // =====================================================================

    function jsonStr(v) {
        function q(s) {
            s = String(s);
            var o = '"';
            for (var i = 0; i < s.length; i++) {
                var c = s.charCodeAt(i);
                if (c == 34) o += '\\"';
                else if (c == 92) o += '\\\\';
                else if (c < 32 || c > 126) { var h = c.toString(16); while (h.length < 4) h = "0" + h; o += "\\u" + h; }
                else o += s.charAt(i);
            }
            return o + '"';
        }
        if (v === null || v === undefined) return "null";
        var t = typeof v;
        if (t == "number") return isFinite(v) ? String(v) : "null";
        if (t == "boolean") return v ? "true" : "false";
        if (t == "string") return q(v);
        if (v instanceof Array) {
            var a = [];
            for (var i = 0; i < v.length; i++) a.push(jsonStr(v[i]));
            return "[" + a.join(",") + "]";
        }
        var parts = [];
        for (var k in v) { if (v.hasOwnProperty(k)) parts.push(q(k) + ":" + jsonStr(v[k])); }
        return "{" + parts.join(",") + "}";
    }

    function parseJSON(s) {
        s = String(s);
        if (!/^\s*\{/.test(s)) throw new Error("not JSON");
        if (typeof JSON !== "undefined" && JSON.parse) return JSON.parse(s);
        return eval("(" + s + ")");
    }

    function inArr(arr, v) { for (var i = 0; i < arr.length; i++) { if (arr[i] == v) return true; } return false; }
    function clamp3(c) {
        var r = [];
        for (var i = 0; i < 3; i++) r.push(Math.max(0, Math.min(1, c[i])));
        return r;
    }
    function fmt(n) { return String(Math.round(n * 100) / 100); }

    // ---- Which Illustrator file / layer does an AE layer come from? ----
    function aiLayerInfo(layer) {
        try {
            if (!(layer instanceof AVLayer)) return null;
            var src = layer.source;
            if (!(src instanceof FootageItem)) return null;
            if (!(src.mainSource instanceof FileSource)) return null;
            var f = src.mainSource.file;
            if (!f) return null;
            var fname = decodeURI(f.name);
            if (!/\.(ai|eps|pdf)$/i.test(fname)) return null;
            var sname = src.name, tail = "/" + fname;
            var merged = true, lname = "";
            if (sname.length > tail.length && sname.substr(sname.length - tail.length) == tail) {
                lname = sname.substr(0, sname.length - tail.length);
                merged = false;
            }
            return { file: f, fileKey: f.fsName, fileName: fname, layerName: lname, merged: merged, srcId: src.id, w: src.width, h: src.height };
        } catch (e) { return null; }
    }

    // When several Illustrator layers share a name, pick the right one by order.
    function occurrence(comp, info) {
        if (info.merged) return 0;
        var ids = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var inf = aiLayerInfo(comp.layer(i));
            if (!inf || inf.merged || inf.fileKey != info.fileKey || inf.layerName != info.layerName) continue;
            if (!inArr(ids, inf.srcId)) ids.push(inf.srcId);
        }
        for (var j = 0; j < ids.length; j++) { if (ids[j] == info.srcId) return j; }
        return 0;
    }

    // ---- Path matching for nested Illustrator layers ----
    function trimS(s) { return String(s).replace(/\s+/g, " ").replace(/^\s+|\s+$/g, ""); }
    function normPath(s) {
        var parts = String(s).split("/"), out = [];
        for (var i = 0; i < parts.length; i++) { var t = trimS(parts[i]); if (t.length) out.push(t); }
        return out.join("/");
    }
    function hasTopLevel(data, name) {
        var n = trimS(name);
        n = normPath(name);
        for (var i = 0; i < data.frames.length; i++) { if (normPath(data.frames[i].layerName) == n) return true; }
        return false;
    }
    // Every AE layer in the comp that comes from this .ai file, by path.
    function ownerMap(comp, fileKey) {
        var m = {};
        for (var i = 1; i <= comp.numLayers; i++) {
            var inf = aiLayerInfo(comp.layer(i));
            if (inf && !inf.merged && inf.fileKey == fileKey) m[normPath(inf.layerName)] = true;
        }
        return m;
    }
    // The deepest AE layer path that contains this text frame.
    function frameOwner(fr, owners) {
        var segs = [];
        var path = fr.path && fr.path.length ? fr.path : [fr.layerName];
        for (var i = 0; i < path.length; i++) { var t = trimS(path[i]); if (t.length) segs.push(t); }
        var tails = [];
        if (fr.name) tails.push(trimS(fr.name));
        if (fr.contentName) tails.push(trimS(fr.contentName));
        // Try every starting depth too, in case the .ai has extra outer
        // layers that AE left out of the name. Deepest match wins.
        var best = null, bestLen = -1, bestStart = 99999;
        for (var s = 0; s < segs.length; s++) {
            var acc = [];
            for (var k = s; k < segs.length; k++) {
                acc.push(segs[k]);
                var key = normPath(acc.join("/"));
                var len = acc.length;
                if (owners[key] && (len > bestLen || (len == bestLen && s < bestStart))) { best = key; bestLen = len; bestStart = s; }
            }
            for (var t = 0; t < tails.length; t++) {
                var key2 = normPath(acc.join("/") + "/" + tails[t]);
                var len2 = acc.length + 1;
                if (owners[key2] && (len2 > bestLen || (len2 == bestLen && s < bestStart))) { best = key2; bestLen = len2; bestStart = s; }
            }
        }
        return best;
    }
    function framePathText(fr) {
        var p = (fr.path && fr.path.length ? fr.path.join(" / ") : fr.layerName);
        return p + " / " + (fr.name || ("\"" + String(fr.contentName || fr.text).substr(0, 30) + "\""));
    }

    function matchArtboard(abs, w, h) {
        for (var i = 0; i < abs.length; i++) {
            var r = abs[i].rect;
            if (Math.abs(Math.abs(r[2] - r[0]) - w) <= 1.01 && Math.abs(Math.abs(r[1] - r[3]) - h) <= 1.01) return abs[i];
        }
        return null;
    }

    // ---- Getting data from Illustrator ----
    function fetchViaBridge(f, names, status) {
        if (typeof BridgeTalk == "undefined") return { error: "cross-app messaging (BridgeTalk) isn't available in this AE scripting engine." };
        var target = null;
        try { target = BridgeTalk.getSpecifier("illustrator"); } catch (e) {}
        if (!target) return { error: "Illustrator wasn't found on this computer." };
        var timeout = 180000;
        try {
            if (!BridgeTalk.isRunning(target)) {
                status("Launching Illustrator...");
                BridgeTalk.launch(target);
                timeout = 400000;
            }
        } catch (e) {}
        var bt = new BridgeTalk();
        bt.target = target;
        bt.body = "(" + AI2AE_extract.toString() + ")(" + jsonStr({ path: f.absoluteURI, fsPath: f.fsName, fileName: decodeURI(f.name), layerNames: names, allFrames: true }) + ");";
        var done = false, res = null, err = null;
        bt.onResult = function (m) { res = m.body; done = true; };
        bt.onError = function (m) { err = m.body; done = true; };
        status("Reading text from Illustrator (" + decodeURI(f.name) + ")...");
        bt.send();
        var t0 = new Date().getTime();
        while (!done && (new Date().getTime() - t0) < timeout) {
            BridgeTalk.pump();
            $.sleep(50);
        }
        if (!done) return { error: "Illustrator didn't answer in time." };
        if (err) return { error: "Illustrator reported: " + err };
        var data;
        try { data = parseJSON(res); } catch (e) { return { error: "couldn't read Illustrator's reply." }; }
        if (!data || data.tool != "AI2AE") return { error: "unexpected reply from Illustrator." };
        if (!data.ok) return { error: data.error || "Illustrator couldn't read the text." };
        return { data: data };
    }

    function readDataFile(df) {
        try {
            df.encoding = "UTF-8";
            if (!df.open("r")) return null;
            var s = df.read();
            df.close();
            var d = parseJSON(s);
            return (d && d.tool == "AI2AE" && d.ok) ? d : null;
        } catch (e) { return null; }
    }

    function getData(f, names, mode, notes, status) {
        var why = "";
        if (mode == "auto") {
            var r = fetchViaBridge(f, names, status);
            if (r.data) return r;
            why = r.error;
        }
        var df = new File(f.fsName + DATA_EXT);
        if (!df.exists && mode == "file") {
            var pick = File.openDialog("Choose the exported text data for " + decodeURI(f.name));
            if (pick) df = pick;
        }
        if (df && df.exists) {
            var d = readDataFile(df);
            if (d) {
                if (why) notes.push("Couldn't talk to Illustrator (" + why + ") - used the exported data file instead.");
                try { if (df.modified < f.modified) notes.push("The exported data for " + decodeURI(f.name) + " is older than the .ai file. Re-export it if the text changed."); } catch (e) {}
                return { data: d };
            }
            return { error: "the data file " + decodeURI(df.name) + " couldn't be read." };
        }
        if (why) return { error: why + " No exported data file was found either - use \"Save Illustrator Exporter...\" and run it in Illustrator." };
        return { error: "no exported data file was found next to " + decodeURI(f.name) + "." };
    }

    // ---- Fonts ----
    function fontAvailable(comp, ps) {
        if (!ps) return false;
        try {
            if (app.fonts && app.fonts.getFontsByPostScriptName) {
                var a = app.fonts.getFontsByPostScriptName(ps);
                if (a && a.length) {
                    for (var i = 0; i < a.length; i++) {
                        var sub = false;
                        try { sub = a[i].isSubstitute; } catch (e) {}
                        if (!sub) return true;
                    }
                }
                return false;
            }
        } catch (e) {}
        // Older AE: set the font on a scratch layer and see if it sticks.
        var L = null, ok = false;
        try {
            L = comp.layers.addText("Aa");
            var pr = L.property("ADBE Text Properties").property("ADBE Text Document");
            var td = pr.value;
            td.font = ps;
            pr.setValue(td);
            ok = (pr.value.font == ps);
        } catch (e) { ok = false; }
        try { if (L) L.remove(); } catch (e) {}
        return ok;
    }

    function confirmMissing(missing) {
        var w = new Window("dialog", SCRIPT_NAME + " - missing fonts");
        w.orientation = "column";
        w.alignChildren = ["fill", "top"];
        var t1 = w.add("statictext", undefined, "These fonts are used in the Illustrator text but aren't installed (or are only substitutes) in After Effects:", { multiline: true });
        t1.preferredSize = [440, 34];
        var et = w.add("edittext", undefined, missing.join("\r\n"), { multiline: true, readonly: true, scrolling: true });
        et.preferredSize = [440, 120];
        var t2 = w.add("statictext", undefined, "Install them and run the script again for an exact match. If you continue, those layers use After Effects' default font, are named \"(missing font)\" and get a red label.", { multiline: true });
        t2.preferredSize = [440, 48];
        var g = w.add("group");
        g.alignment = "right";
        g.add("button", undefined, "Cancel", { name: "cancel" });
        g.add("button", undefined, "Create Anyway", { name: "ok" });
        return w.show() == 1;
    }

    // ---- Text document building ----
    function setp(o, k, v, ctx) {
        try { o[k] = v; return true; }
        catch (e) { if (ctx) ctx.unsupported[k] = true; return false; }
    }

    function justEnum(j) {
        if (typeof ParagraphJustification == "undefined") return null;
        switch (j) {
            case "center": return ParagraphJustification.CENTER_JUSTIFY;
            case "right": return ParagraphJustification.RIGHT_JUSTIFY;
            case "fullLeft": return ParagraphJustification.FULL_JUSTIFY_LASTLINE_LEFT;
            case "fullCenter": return ParagraphJustification.FULL_JUSTIFY_LASTLINE_CENTER;
            case "fullRight": return ParagraphJustification.FULL_JUSTIFY_LASTLINE_RIGHT;
            case "fullAll": return ParagraphJustification.FULL_JUSTIFY_LASTLINE_FULL;
            default: return ParagraphJustification.LEFT_JUSTIFY;
        }
    }

    function applyChar(o, s, ctx, withStroke, k) {
        if (s.font && !ctx.missing[s.font]) setp(o, "font", s.font, ctx);
        setp(o, "fontSize", Math.max(0.1, s.size * k), ctx);
        if (s.fill) { setp(o, "applyFill", true, ctx); setp(o, "fillColor", clamp3(s.fill), ctx); }
        else setp(o, "applyFill", false, ctx);
        if (withStroke && s.stroke && s.strokeWeight > 0) {
            setp(o, "applyStroke", true, ctx);
            setp(o, "strokeColor", clamp3(s.stroke), ctx);
            setp(o, "strokeWidth", s.strokeWeight * k, ctx);
            setp(o, "strokeOverFill", false, ctx);
        } else setp(o, "applyStroke", false, ctx);
        setp(o, "tracking", s.tracking || 0, ctx);
        if (s.autoLeading) {
            if (!setp(o, "autoLeading", true, ctx)) setp(o, "leading", s.leading * k, ctx);
        } else {
            setp(o, "autoLeading", false, ctx);
            setp(o, "leading", s.leading * k, ctx);
        }
        if (s.baselineShift) setp(o, "baselineShift", s.baselineShift * k, ctx);
        if (s.hScale != null && Math.abs(s.hScale - 100) > 0.01) setp(o, "horizontalScale", s.hScale * ctx.scaleUnit, ctx);
        if (s.vScale != null && Math.abs(s.vScale - 100) > 0.01) setp(o, "verticalScale", s.vScale * ctx.scaleUnit, ctx);
        if (s.caps == "all") setp(o, "allCaps", true, ctx);
        else if (s.caps == "small" || s.caps == "allsmall") setp(o, "smallCaps", true, ctx);
        if (s.pos == "super") setp(o, "superscript", true, ctx);
        else if (s.pos == "sub") setp(o, "subscript", true, ctx);
        if (typeof AutoKernType != "undefined" && s.kernType != "metrics") {
            try {
                if (s.kernType == "optical") setp(o, "autoKernType", AutoKernType.OPTICAL_KERN, ctx);
                else if (s.kernType == "none") setp(o, "autoKernType", AutoKernType.NO_AUTO_KERN, ctx);
            } catch (e) {}
        }
        if (s.kerning) setp(o, "kerning", s.kerning, ctx);
    }

    function applyPara(o, pr, ctx, k) {
        var je = justEnum(pr.just);
        if (je !== null) setp(o, "justification", je, ctx);
        if (pr.spaceBefore) setp(o, "spaceBefore", pr.spaceBefore * k, ctx);
        if (pr.spaceAfter) setp(o, "spaceAfter", pr.spaceAfter * k, ctx);
        if (pr.firstIndent) setp(o, "firstLineIndent", pr.firstIndent * k, ctx);
        if (pr.leftIndent) setp(o, "startIndent", pr.leftIndent * k, ctx);
        if (pr.rightIndent) setp(o, "endIndent", pr.rightIndent * k, ctx);
    }

    function applyTD(prop, text, runs, paras, ctx, withStroke, k, warnings) {
        var td = prop.value;
        try { td.resetCharStyle(); } catch (e) {}
        try { td.resetParagraphStyle(); } catch (e) {}
        td.text = text;
        if (ctx.scaleUnit === null) {
            try { ctx.scaleUnit = (td.horizontalScale > 10) ? 1 : 0.01; } catch (e) { ctx.scaleUnit = 0.01; }
        }
        var base = runs.length ? runs[0].s : null;
        if (base) applyChar(td, base, ctx, withStroke, k);
        if (paras.length) applyPara(td, paras[0], ctx, k);

        var perChar = false;
        try { perChar = !!td.characterRange; } catch (e) {}
        if (runs.length > 1 || paras.length > 1) {
            if (perChar) {
                for (var i = 1; i < runs.length; i++) {
                    var r = runs[i];
                    if (r.len <= 0) continue;
                    try { applyChar(td.characterRange(r.start, r.start + r.len), r.s, ctx, withStroke, k); } catch (e) {}
                }
                for (var j = 1; j < paras.length; j++) {
                    try { applyPara(td.paragraphRange(j, j + 1), paras[j], ctx, k); } catch (e) {}
                }
            } else if (warnings && !ctx.mixedWarned) {
                ctx.mixedWarned = true;
                warnings.push("Mixed styles in one text need After Effects 24.3 or newer - the first style was applied to the whole layer.");
            }
        }
        prop.setValue(td);
    }

    // Insert soft line breaks where Illustrator wrapped area text.
    function withWraps(text, runs, paras, wraps) {
        if (!wraps || !wraps.length) return { text: text, runs: runs, paras: paras };
        var out = "", last = 0, i;
        for (i = 0; i < wraps.length; i++) { out += text.substring(last, wraps[i]) + "\u0003"; last = wraps[i]; }
        out += text.substring(last);
        function before(pos, inclusive) {
            var n = 0;
            for (var w = 0; w < wraps.length; w++) { if (wraps[w] < pos || (inclusive && wraps[w] == pos)) n++; }
            return n;
        }
        function remap(arr) {
            var res = [];
            for (var a = 0; a < arr.length; a++) {
                var o = {};
                for (var key in arr[a]) { if (arr[a].hasOwnProperty(key)) o[key] = arr[a][key]; }
                var s = arr[a].start, e = arr[a].start + arr[a].len;
                o.start = s + before(s, true);
                o.len = (e + before(e, false)) - o.start;
                res.push(o);
            }
            return res;
        }
        return { text: out, runs: remap(runs), paras: remap(paras) };
    }

    // ---- Geometry ----
    // AE layer rotation/scale from the Illustrator text matrix.
    function decompose(rec, yUp) {
        var a = rec.matrix[0], b = rec.matrix[1], c = rec.matrix[2], d = rec.matrix[3];
        var m11 = a, m12 = yUp ? -c : c, m21 = yUp ? -b : b, m22 = d;
        var phi = Math.atan2(m21, m11);
        var sx = Math.sqrt(m11 * m11 + m21 * m21);
        if (sx < 1e-9) sx = 1e-9;
        var sy = (m11 * m22 - m12 * m21) / sx;
        var cs = Math.cos(phi), sn = Math.sin(phi);
        return {
            rot: phi * 180 / Math.PI, sx: sx, sy: sy, cos: cs, sin: sn,
            skew: Math.abs(m12 + sy * sn) + Math.abs(m22 - sy * cs),
            a: a, b: b, c: c, d: d
        };
    }

    function refX(just, l, r) {
        if (just == "center" || just == "fullCenter") return (l + r) / 2;
        if (just == "right" || just == "fullRight") return r;
        return l;
    }

    // Puts the AE layer so its rendered glyphs sit on Illustrator's glyphs.
    function placeLayer(layer, rec, T, ab, yUp, t) {
        var tr = layer.property("ADBE Transform Group");
        var rect = layer.sourceRectAtTime(t, false);
        var just = rec.paras.length ? rec.paras[0].just : "left";
        function toSpace(pt) { return [pt[0] - ab.rect[0], yUp ? (ab.rect[1] - pt[1]) : (pt[1] - ab.rect[1])]; }
        var C, s, exact = false;
        if (rec.glyph && rec.origin && rect.width > 0 && rect.height > 0) {
            var g = rec.glyph;
            var gx = refX(just, g.l, g.r), gy = g.t;
            var P = [rec.origin[0] + T.a * gx + T.c * gy, rec.origin[1] + T.b * gx + T.d * gy];
            C = toSpace(P);
            s = [refX(just, rect.left, rect.left + rect.width), rect.top];
            exact = true;
        } else {
            C = toSpace(rec.anchor || [ab.rect[0], ab.rect[1]]);
            s = [0, 0];
        }
        var vx = T.sx * s[0], vy = T.sy * s[1];
        var pos = [C[0] - (T.cos * vx - T.sin * vy), C[1] - (T.sin * vx + T.cos * vy)];
        tr.property("ADBE Anchor Point").setValue([0, 0]);
        tr.property("ADBE Scale").setValue([T.sx * 100, T.sy * 100]);
        tr.property("ADBE Rotate Z").setValue(T.rot);
        tr.property("ADBE Position").setValue(pos);
        return { rect: rect, exact: exact };
    }

    function runsUseMissing(runs, missing) {
        for (var i = 0; i < runs.length; i++) { if (runs[i].s.font && missing[runs[i].s.font]) return true; }
        return false;
    }
    function hasStroke(runs) {
        for (var i = 0; i < runs.length; i++) { if (runs[i].s.stroke && runs[i].s.strokeWeight > 0) return true; }
        return false;
    }
    function snippet(text) {
        var s = String(text).replace(/[\r\n\u0003]+/g, " ").replace(/^\s+|\s+$/g, "");
        return s.length > 28 ? s.substr(0, 27) + "\u2026" : s;
    }

    function isTransformed(L) {
        try {
            var tr = L.property("ADBE Transform Group");
            var sc = tr.property("ADBE Scale").value, rot = tr.property("ADBE Rotate Z").value;
            if (L.parent) return true;
            if (Math.abs(sc[0] - 100) > 0.001 || Math.abs(sc[1] - 100) > 0.001 || Math.abs(rot) > 0.001) return true;
            if (L.threeDLayer) return true;
        } catch (e) {}
        return false;
    }

    function buildFrame(comp, rec, job, ctx, t) {
        var w = [];
        for (var wi = 0; wi < rec.warnings.length; wi++) w.push(rec.warnings[wi]);
        var asBox = (rec.kind == "area") && ctx.opts.areaMode == "box" && rec.box && rec.box[0] > 1 && rec.box[1] > 1;
        var content = { text: rec.text, runs: rec.runs, paras: rec.paras };
        if (rec.kind == "area" && !asBox) content = withWraps(rec.text, rec.runs, rec.paras, rec.wraps);

        var layer = asBox ? comp.layers.addBoxText([rec.box[0], rec.box[1]]) : comp.layers.addText("x");
        var prop = layer.property("ADBE Text Properties").property("ADBE Text Document");
        var missingFont = runsUseMissing(content.runs, ctx.missing);
        var k = 1;
        applyTD(prop, content.text, content.runs, content.paras, ctx, false, k, w);

        var T = decompose(rec, ctx.yUp);
        if (T.skew > 0.01) w.push("The text is skewed in Illustrator; AE text layers can't be skewed, so the skew was dropped.");
        var pl = placeLayer(layer, rec, T, ctx.ab, ctx.yUp, t);
        if (!pl.exact) w.push("Placed by the text anchor (glyph bounds unavailable) - check the position.");

        // Self-check: same font should render the same size. A uniform
        // mismatch means Illustrator stores the scale differently - fix it.
        if (pl.exact && !missingFont && !asBox) {
            var g = rec.glyph;
            var aiW = g.r - g.l, aiH = Math.abs(g.t - g.b);
            var kw = aiW / pl.rect.width, kh = aiH / pl.rect.height;
            if (kh > 0.05 && kh < 20 && Math.abs(kw - kh) / kh < 0.015 && Math.abs(kh - 1) > 0.01) {
                k = (kw + kh) / 2;
                applyTD(prop, content.text, content.runs, content.paras, ctx, false, k, null);
                pl = placeLayer(layer, rec, T, ctx.ab, ctx.yUp, t);
            }
        }
        if (pl.exact && !missingFont) {
            var g2 = rec.glyph;
            var dw = Math.abs((g2.r - g2.l) - pl.rect.width), dh = Math.abs(Math.abs(g2.t - g2.b) - pl.rect.height);
            var tolW = Math.max(1.5, 0.02 * (g2.r - g2.l)), tolH = Math.max(1.5, 0.02 * Math.abs(g2.t - g2.b));
            if (dw > tolW || dh > tolH) {
                w.push("Rendered size differs from Illustrator by " + fmt(dw) + " x " + fmt(dh) + " px (kerning, leading or line wrapping) - aligned on the first line's " + ((rec.paras.length && (rec.paras[0].just == "center" || rec.paras[0].just == "right")) ? rec.paras[0].just : "left") + " edge.");
            }
        }

        if (hasStroke(content.runs)) applyTD(prop, content.text, content.runs, content.paras, ctx, true, k, null);

        if (ctx.opts.opacity && rec.opacity < 0.999) {
            try { layer.property("ADBE Transform Group").property("ADBE Opacity").setValue(rec.opacity * 100); } catch (e) {}
        }

        // Follow the original layer into its real place in the comp.
        var orig = job.layer;
        if (ctx.space == "footage") {
            var jumped = false;
            try { if (layer.setParentWithJump) { layer.setParentWithJump(orig); jumped = true; } } catch (e) {}
            if (!jumped) {
                try {
                    var otr = orig.property("ADBE Transform Group");
                    var op = otr.property("ADBE Position").value, oa = otr.property("ADBE Anchor Point").value;
                    var lp = layer.property("ADBE Transform Group").property("ADBE Position");
                    var cur = lp.value;
                    lp.setValue([cur[0] + op[0] - oa[0], cur[1] + op[1] - oa[1]]);
                    if (isTransformed(orig)) w.push("The original layer is scaled/rotated/parented and this AE version can't follow it - check the position.");
                } catch (e) {}
            } else if (!ctx.opts.parent) {
                try { layer.parent = orig.parent; } catch (e) {}
            }
        } else if (ctx.opts.parent) {
            try { layer.parent = orig; } catch (e) {}
        }

        // Name, order, timing, notes
        var nm = rec.name ? rec.name : (job.multi ? (job.baseName + " - " + snippet(rec.text)) : (job.baseName + " (Text)"));
        if (missingFont) nm += " (missing font)";
        try { layer.name = nm; } catch (e) {}
        try { layer.moveBefore(orig); } catch (e) {}
        try { layer.inPoint = orig.inPoint; layer.outPoint = orig.outPoint; } catch (e) {}
        try { layer.label = missingFont ? 1 : orig.label; } catch (e) {}
        try { layer.comment = "Recreated by " + SCRIPT_NAME + " from Illustrator layer \"" + rec.layerName + "\" in " + job.info.fileName; } catch (e) {}
        return { layer: layer, warnings: w, missingFont: missingFont };
    }

    // ---- Main ----
    function run(opts, status) {
        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) {
            alert("Open the composition you imported from Illustrator, select its text layers, then run this again.", SCRIPT_NAME);
            return;
        }
        var sel = comp.selectedLayers;
        if (!sel || !sel.length) {
            alert("Select one or more Illustrator layers in the timeline first.", SCRIPT_NAME);
            return;
        }

        var report = [], notes = [], jobs = [], i, j, outlinedReported = false, hiddenCount = 0;
        for (i = 0; i < sel.length; i++) {
            var info = aiLayerInfo(sel[i]);
            if (!info) { report.push("Skipped \"" + sel[i].name + "\": not a layer from an Illustrator file."); continue; }
            jobs.push({ layer: sel[i], info: info, occ: occurrence(comp, info) });
        }
        if (!jobs.length) { showReport(report, "Nothing to do."); return; }

        // One Illustrator round-trip per .ai file.
        var files = {}, fileOrder = [];
        for (i = 0; i < jobs.length; i++) {
            var key = jobs[i].info.fileKey;
            if (!files[key]) { files[key] = { file: jobs[i].info.file, names: [], whole: false, jobs: [] }; fileOrder.push(key); }
            var fe = files[key];
            fe.jobs.push(jobs[i]);
            if (jobs[i].info.merged) fe.whole = true;
            else if (!inArr(fe.names, jobs[i].info.layerName)) fe.names.push(jobs[i].info.layerName);
        }
        for (i = 0; i < fileOrder.length; i++) {
            var fx = files[fileOrder[i]];
            // The .ai isn't where the footage says (moved, converted or
            // opened on another computer): let the user point to it.
            var missingSrc = !fx.file.exists;
            try { if (fx.jobs[0].layer.source.footageMissing) missingSrc = true; } catch (e) {}
            if (missingSrc) {
                var nmF = decodeURI(fx.file.name);
                if (confirm("After Effects can't find the Illustrator file for these layers:\n" + fx.file.fsName + "\n\nLocate \"" + nmF + "\" now?", false, SCRIPT_NAME)) {
                    var pickAi = File.openDialog("Locate " + nmF);
                    if (pickAi && pickAi.exists) {
                        fx.file = pickAi;
                        notes.push("Used " + pickAi.fsName + " in place of the missing " + nmF + ". Tip: File > Dependencies > Find Missing Footage (or right-click the footage > Replace Footage) to relink it in the project too.");
                    }
                }
                if (!fx.file.exists) {
                    fx.data = null;
                    fx.error = "the Illustrator file isn't at " + fx.file.fsName + ". Relink the footage or locate the .ai when asked.";
                    continue;
                }
            }
            var r = getData(fx.file, fx.whole ? null : fx.names, opts.source, notes, status);
            fx.data = r.data || null;
            fx.error = r.error || "";
            if (fx.data) {
                for (j = 0; j < fx.data.warnings.length; j++) notes.push(fx.data.warnings[j]);
                if (fx.data.skippedHidden) notes.push(fx.data.skippedHidden + " hidden text frame(s) in " + decodeURI(fx.file.name) + " were skipped.");
            }
        }

        var created = [], fontSet = {}, fontLabel = {};
        // Collect fonts first so missing ones are reported before anything is built.
        for (i = 0; i < fileOrder.length; i++) {
            var fd = files[fileOrder[i]].data;
            if (!fd) continue;
            for (j = 0; j < fd.frames.length; j++) {
                var rr = fd.frames[j].runs;
                for (var q = 0; q < rr.length; q++) {
                    var s = rr[q].s;
                    if (s.font && !fontSet[s.font]) { fontSet[s.font] = true; fontLabel[s.font] = (s.family || s.font) + (s.style ? " " + s.style : "") + "   [" + s.font + "]"; }
                }
            }
        }

        app.beginUndoGroup(SCRIPT_NAME);
        try {
            status("Checking fonts...");
            var missing = {}, missingList = [];
            for (var ps in fontSet) {
                if (!fontSet.hasOwnProperty(ps)) continue;
                if (!fontAvailable(comp, ps)) { missing[ps] = true; missingList.push(fontLabel[ps]); }
            }
            if (missingList.length && !confirmMissing(missingList)) { status("Cancelled - missing fonts."); return; }

            var t = comp.time;
            var ctx = { opts: opts, missing: missing, unsupported: {}, scaleUnit: null, mixedWarned: false };

            for (i = 0; i < jobs.length; i++) {
                var job = jobs[i];
                var fentry = files[job.info.fileKey];
                var label = "\"" + job.layer.name + "\"";
                if (!fentry.data) { report.push(label + ": " + fentry.error); continue; }
                var data = fentry.data;

                // Map Illustrator artboard space -> AE space.
                var ab = matchArtboard(data.artboards, job.info.w, job.info.h);
                if (ab) ctx.space = "footage";
                else if (job.info.merged) {
                    report.push(label + ": couldn't match this footage to an Illustrator artboard (was the footage renamed or cropped?).");
                    continue;
                } else {
                    ab = matchArtboard(data.artboards, comp.width, comp.height);
                    if (!ab) {
                        report.push(label + ": the comp size doesn't match any Illustrator artboard. Run this in the comp created by the Illustrator import.");
                        continue;
                    }
                    ctx.space = "comp";
                    if (isTransformed(job.layer)) notes.push(label + " has been moved, scaled or parented since import - its text was placed where it is in Illustrator.");
                }
                ctx.ab = ab;
                ctx.yUp = data.yUp;

                // Frames that belong to this AE layer.
                var frames = [];
                if (job.info.merged) frames = data.frames.slice(0);
                else if (job.info.layerName.indexOf("/") >= 0 || !hasTopLevel(data, job.info.layerName)) {
                    // Nested Illustrator structure: AE layer names are paths
                    // ("Main Visual / UI Container / ... / Event").
                    var owners = ownerMap(comp, job.info.fileKey);
                    var mine = normPath(job.info.layerName);
                    for (j = 0; j < data.frames.length; j++) {
                        if (frameOwner(data.frames[j], owners) == mine) frames.push(data.frames[j]);
                    }
                } else {
                    var idxs = [];
                    for (j = 0; j < data.frames.length; j++) {
                        var fr = data.frames[j];
                        if (normPath(fr.layerName) == normPath(job.info.layerName) && !inArr(idxs, fr.layerIndex)) idxs.push(fr.layerIndex);
                    }
                    idxs.sort(function (x, y) { return x - y; });
                    var want = idxs.length ? idxs[Math.min(job.occ, idxs.length - 1)] : null;
                    for (j = 0; j < data.frames.length; j++) {
                        if (normPath(data.frames[j].layerName) == normPath(job.info.layerName) && data.frames[j].layerIndex == want) frames.push(data.frames[j]);
                    }
                }
                var kept = [];
                for (j = 0; j < frames.length; j++) {
                    if (String(frames[j].text).replace(/[\s\u0003]/g, "").length) kept.push(frames[j]);
                }
                frames = kept;
                if (!frames.length) {
                    if (data.totalText === 0) {
                        if (!outlinedReported) {
                            outlinedReported = true;
                            report.unshift("Checked: " + (data.docName || "the .ai file") + " contains NO live text at all - every word in it has been converted to outlines (shapes). There's nothing for the script to read. You need a version of the artwork with live text (see the tip in the chat).");
                        }
                        report.push(label + ": no live text (outlined in the .ai).");
                    } else if (!data.frames.length) {
                        report.push(label + ": the file has " + data.totalText + " text frame(s), but all are hidden or locked away from the import (" + (data.skippedHidden || 0) + " hidden). Top-level layers: " + (data.topLayers || []).join(", "));
                    } else {
                        var sample = [];
                        for (j = 0; j < data.frames.length && sample.length < 3; j++) sample.push(framePathText(data.frames[j]));
                        report.push(label + ": no Illustrator text matched this layer. The file has " + data.frames.length + " live text frame(s), e.g. at: " + sample.join("  |  ") + "   (top-level layers: " + (data.topLayers || []).join(", ") + ")");
                    }
                    continue;
                }
                frames.sort(function (x, y) { return y.z - x.z; });

                job.multi = frames.length > 1;
                job.baseName = job.info.merged ? decodeURI(job.info.fileName).replace(/\.[^.]+$/, "") : job.info.layerName;

                var okCount = 0, failCount = 0;
                for (j = 0; j < frames.length; j++) {
                    status("Creating " + (created.length + 1) + "...");
                    try {
                        var res = buildFrame(comp, frames[j], job, ctx, t);
                        created.push(res.layer);
                        okCount++;
                        try { res.layer.enabled = true; } catch (e0) {}
                        if (res.warnings.length) report.push("\"" + res.layer.name + "\": " + res.warnings.join(" | "));
                    } catch (e) {
                        failCount++;
                        report.push(label + ": failed to create text \"" + snippet(frames[j].text) + "\" - " + e.toString() + (e.line ? " (line " + e.line + ")" : ""));
                    }
                }

                // Hide the original once ALL its text was recreated.
                if (opts.hideOriginals && okCount > 0) {
                    if (job.info.merged) {
                        notes.push(label + " was left visible: it holds the whole Illustrator file (imported as one footage layer), so hiding it would hide all the artwork.");
                    } else if (failCount > 0) {
                        notes.push(label + " was left visible because " + failCount + " of its text item(s) couldn't be recreated.");
                    } else {
                        try { job.layer.enabled = false; hiddenCount++; }
                        catch (eh) { notes.push(label + " couldn't be hidden (" + eh.toString() + ")."); }
                    }
                }
            }

            var uns = [];
            for (var u in ctx.unsupported) { if (ctx.unsupported.hasOwnProperty(u)) uns.push(u); }
            if (uns.length) notes.push("This After Effects version couldn't set: " + uns.join(", ") + ". Update AE for full styling.");

            if (created.length) {
                for (i = 1; i <= comp.numLayers; i++) { try { comp.layer(i).selected = false; } catch (e) {} }
                for (i = 0; i < created.length; i++) { try { created[i].selected = true; } catch (e) {} }
            }
        } finally {
            app.endUndoGroup();
        }

        var head = "Created " + created.length + " text layer" + (created.length == 1 ? "" : "s") + "." + (hiddenCount ? " Hid " + hiddenCount + " original layer" + (hiddenCount == 1 ? "" : "s") + "." : "");
        status(head);
        var all = notes.concat(report);
        if (all.length) showReport(all, head);
    }

    function showReport(lines, title) {
        var w = new Window("dialog", SCRIPT_NAME);
        w.orientation = "column";
        w.alignChildren = ["fill", "top"];
        w.add("statictext", undefined, title);
        var et = w.add("edittext", undefined, lines.join("\r\n\r\n"), { multiline: true, readonly: true, scrolling: true });
        et.preferredSize = [560, 260];
        var b = w.add("button", undefined, "OK", { name: "ok" });
        b.alignment = "right";
        w.show();
    }

    // Writes a standalone Illustrator script that exports the text data
    // next to the .ai file (used when AE can't talk to Illustrator).
    function saveExporter() {
        var f = File.saveDialog("Save the Illustrator exporter script");
        if (!f) return;
        if (!/\.jsx$/i.test(f.name)) f = new File(f.fsName + ".jsx");
        var src = "#target illustrator\n" +
            "// " + SCRIPT_NAME + " " + VERSION + " - Illustrator exporter.\n" +
            "// Open your .ai file, run this script (File > Scripts > Other Script...),\n" +
            "// then run the After Effects script with 'From exported data file' or 'Automatically'.\n" +
            "(function () {\n" +
            "  var EXTRACT = " + AI2AE_extract.toString() + ";\n" +
            "  if (!app.documents.length) { alert('Open your Illustrator file first.'); return; }\n" +
            "  var d = app.activeDocument, full = null;\n" +
            "  try { full = d.fullName; } catch (e) {}\n" +
            "  if (!full || !full.exists) { alert('Save this document first - After Effects uses the saved .ai file.'); return; }\n" +
            "  if (!d.saved) { if (confirm('Save changes first? The exported data must match the saved file that After Effects uses.')) d.save(); else return; }\n" +
            "  var res = EXTRACT({ path: full.absoluteURI, layerNames: null });\n" +
            "  var out = new File(full.fsName + '" + DATA_EXT + "');\n" +
            "  out.encoding = 'UTF-8';\n" +
            "  if (!out.open('w')) { alert('Could not write ' + out.fsName); return; }\n" +
            "  out.write(res); out.close();\n" +
            "  var n = 0; try { n = (res.match(/\"layerIndex\"/g) || []).length; } catch (e) {}\n" +
            "  alert('Exported ' + n + ' text frame(s) to:\\n' + out.fsName);\n" +
            "})();\n";
        f.encoding = "UTF-8";
        if (!f.open("w")) { alert("Couldn't write " + f.fsName + ". Check 'Allow Scripts to Write Files and Access Network' in AE preferences.", SCRIPT_NAME); return; }
        f.write(src);
        f.close();
        alert("Saved: " + f.fsName + "\n\nIn Illustrator: open your .ai file, then File > Scripts > Other Script... and pick this file. It writes the text data next to your .ai file.", SCRIPT_NAME);
    }

    function showHelp() {
        alert(
            SCRIPT_NAME + " " + VERSION + "\n\n" +
            "1. Import your .ai file as Composition - Retain Layer Sizes (or Composition).\n" +
            "2. Open that comp and select the Illustrator layers that contain text.\n" +
            "3. Click Create Text Layers.\n\n" +
            "Illustrator opens the same file in the background, reads every text frame and measures it. " +
            "New AE text layers appear directly above each original, which is left untouched. One Undo removes everything.\n\n" +
            "Tips:\n" +
            "- Run it right after import, before moving Retain-Layer-Size layers.\n" +
            "- Keep the .ai saved: AE shows the saved file.\n" +
            "- No Illustrator link? Use Save Illustrator Exporter..., run it in Illustrator, then choose 'From exported data file'.",
            SCRIPT_NAME);
    }

    // ---- UI ----
    function buildUI(host) {
        var win = (host instanceof Panel) ? host : new Window("palette", SCRIPT_NAME, undefined, { resizeable: true });
        win.orientation = "column";
        win.alignChildren = ["fill", "top"];
        win.spacing = 8;
        win.margins = 12;

        var pSrc = win.add("panel", undefined, "Read Illustrator text");
        pSrc.alignChildren = ["left", "top"];
        pSrc.margins = [10, 14, 10, 8];
        var rbAuto = pSrc.add("radiobutton", undefined, "Automatically (via Illustrator)");
        var rbFile = pSrc.add("radiobutton", undefined, "From exported data file");
        rbAuto.value = true;

        var pOpt = win.add("panel", undefined, "Options");
        pOpt.alignChildren = ["left", "top"];
        pOpt.margins = [10, 14, 10, 8];
        var gArea = pOpt.add("group");
        gArea.add("statictext", undefined, "Area text as:");
        var ddArea = gArea.add("dropdownlist", undefined, ["Paragraph text box", "Point text (exact line breaks)"]);
        ddArea.selection = 0;
        var cbOpacity = pOpt.add("checkbox", undefined, "Match opacity");
        cbOpacity.value = true;
        var cbParent = pOpt.add("checkbox", undefined, "Parent new text to the original layer");
        cbParent.value = false;
        var cbHide = pOpt.add("checkbox", undefined, "Hide original layers after creating text");
        cbHide.value = true;

        var btnRun = win.add("button", undefined, "Create Text Layers");
        var gMore = win.add("group");
        gMore.alignChildren = ["fill", "center"];
        var btnExp = gMore.add("button", undefined, "Save Illustrator Exporter...");
        var btnHelp = gMore.add("button", undefined, "?");
        btnHelp.preferredSize = [30, -1];
        var stat = win.add("statictext", undefined, "Select Illustrator layers, then click Create.", { truncate: "end" });
        stat.preferredSize = [260, -1];

        function status(msg) { try { stat.text = msg; if (win.update) win.update(); } catch (e) {} }

        btnRun.onClick = function () {
            var opts = {
                source: rbFile.value ? "file" : "auto",
                areaMode: ddArea.selection && ddArea.selection.index == 1 ? "point" : "box",
                opacity: cbOpacity.value,
                parent: cbParent.value,
                hideOriginals: cbHide.value
            };
            try { run(opts, status); }
            catch (e) { alert("Something went wrong: " + e.toString() + (e.line ? " (line " + e.line + ")" : ""), SCRIPT_NAME); status("Error - see message."); }
        };
        btnExp.onClick = function () { try { saveExporter(); } catch (e) { alert(e.toString(), SCRIPT_NAME); } };
        btnHelp.onClick = showHelp;

        win.onResizing = win.onResize = function () { try { this.layout.resize(); } catch (e) {} };
        if (win instanceof Window) { win.center(); win.show(); }
        else { win.layout.layout(true); win.layout.resize(); }
        return win;
    }

    buildUI(thisObj);

})(this);
