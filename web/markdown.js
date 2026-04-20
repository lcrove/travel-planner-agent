/* 极简 Markdown 渲染 (先转义 HTML, 防止 LLM / 外部数据注入脚本) */
(function () {
	const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

	function inline(s) {
		return esc(s)
			.replace(/`([^`]+)`/g, "<code>$1</code>")
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
			.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
	}

	function table(rows) {
		const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
		const head = cells(rows[0]);
		const body = rows.slice(2).map(cells);
		return `<table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${body
			.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
			.join("")}</tbody></table>`;
	}

	window.renderMarkdown = function (src) {
		const lines = String(src ?? "").replace(/\r/g, "").split("\n");
		const out = [];
		let i = 0;
		while (i < lines.length) {
			const line = lines[i];
			if (/^```/.test(line)) {
				const buf = [];
				i++;
				while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
				i++;
				out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
				continue;
			}
			if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?[\s:-]+\|/.test(lines[i + 1] ?? "")) {
				const rows = [];
				while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
				out.push(table(rows));
				continue;
			}
			const h = line.match(/^(#{1,6})\s+(.*)$/);
			if (h) {
				out.push(`<h${Math.min(h[1].length + 2, 6)}>${inline(h[2])}</h${Math.min(h[1].length + 2, 6)}>`);
				i++;
				continue;
			}
			if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
				out.push("<hr/>");
				i++;
				continue;
			}
			if (/^\s*>/.test(line)) {
				const buf = [];
				while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
				out.push(`<blockquote>${inline(buf.join(" "))}</blockquote>`);
				continue;
			}
			if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
				const ordered = /^\s*\d+\./.test(line);
				const buf = [];
				while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) buf.push(lines[i++].replace(/^\s*([-*+]|\d+\.)\s+/, ""));
				const tag = ordered ? "ol" : "ul";
				out.push(`<${tag}>${buf.map((b) => `<li>${inline(b)}</li>`).join("")}</${tag}>`);
				continue;
			}
			if (!line.trim()) {
				i++;
				continue;
			}
			const buf = [];
			while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*\||\s*>|\s*([-*+]|\d+\.)\s)/.test(lines[i])) buf.push(lines[i++]);
			if (!buf.length) buf.push(lines[i++]);
			out.push(`<p>${buf.map(inline).join("<br/>")}</p>`);
		}
		return out.join("\n");
	};
	window.escapeHtml = esc;
})();
