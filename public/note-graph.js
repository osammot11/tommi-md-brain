function graphLayout(notes, links) {
  const byPath = new Map(notes.map(note => [note.path, {
    ...note, label: note.name.replace(/\.(md|markdown)$/i, ''), neighbors: new Set()
  }]));
  const edges = [];
  for (const { from, to } of links) {
    const source = byPath.get(from), target = byPath.get(to);
    if (!source || !target) continue;
    source.neighbors.add(target);
    target.neighbors.add(source);
    edges.push({ source, target });
  }
  const nodes = [...byPath.values()];
  const unseen = new Set(nodes);
  const groups = [];
  for (const first of nodes) {
    if (!unseen.delete(first)) continue;
    const members = [first];
    for (const node of members) {
      for (const neighbor of node.neighbors) if (unseen.delete(neighbor)) members.push(neighbor);
    }
    const size = members.length === 1 ? 76 : 100 + 85 * Math.sqrt(members.length);
    groups.push({ members, size });
  }

  const rowWidth = Math.sqrt(groups.reduce((area, group) => area + group.size ** 2, 0)) * 1.25;
  let x = 0, y = 0, height = 0;
  for (const { members, size } of groups.sort((a, b) => b.size - a.size)) {
    if (x > 0 && x + size > rowWidth) { x = 0; y += height; height = 0; }
    const center = { x: x + size / 2, y: y + size / 2, radius: size / 2 - 15 };
    members.sort((a, b) => b.neighbors.size - a.neighbors.size);
    for (const [index, node] of members.entries()) {
      const angle = index * 2.399963, distance = 35 * Math.sqrt(index);
      Object.assign(node, { center, x: center.x + Math.cos(angle) * distance, y: center.y + Math.sin(angle) * distance });
    }
    height = Math.max(height, size);
    x += size;
  }

  const linked = nodes.filter(node => node.neighbors.size);
  const cellSize = 64;
  const key = (col, row) => col + ',' + row;
  for (let step = 0; step < 28 && linked.length; step++) {
    const grid = new Map();
    for (const node of linked) {
      const id = key(Math.floor(node.x / cellSize), Math.floor(node.y / cellSize));
      if (!grid.has(id)) grid.set(id, { count: 0, x: 0, y: 0 });
      const cell = grid.get(id);
      cell.count++; cell.x += node.x; cell.y += node.y;
      node.dx = (node.center.x - node.x) * .017;
      node.dy = (node.center.y - node.y) * .017;
    }
    for (const node of linked) {
      const col = Math.floor(node.x / cellSize), row = Math.floor(node.y / cellSize);
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        const cell = grid.get(key(col + ox, row + oy));
        if (!cell) continue;
        const self = Number(!ox && !oy), count = cell.count - self;
        if (!count) continue;
        const dx = node.x - (cell.x - node.x * self) / count;
        const dy = node.y - (cell.y - node.y * self) / count;
        const push = Math.min(.5, 160 * count / (dx * dx + dy * dy + 96));
        node.dx += dx * push;
        node.dy += dy * push;
      }
    }
    for (const { source, target } of edges) {
      const dx = target.x - source.x, dy = target.y - source.y;
      const force = (1 - 70 / Math.max(1, Math.hypot(dx, dy))) * .055;
      source.dx += dx * force; source.dy += dy * force;
      target.dx -= dx * force; target.dy -= dy * force;
    }
    for (const node of linked) {
      const { center } = node;
      const dx = node.x + node.dx - center.x, dy = node.y + node.dy - center.y;
      const limit = Math.min(1, center.radius / (Math.hypot(dx, dy) || 1));
      node.x = center.x + dx * limit;
      node.y = center.y + dy * limit;
    }
  }
  return { nodes, edges };
}

export function createNoteGraph(root, { openNote }) {
  const get = id => root.querySelector('#graph-' + id);
  const canvas = get('canvas'), context = canvas.getContext('2d');
  const search = get('search'), isolated = get('isolated'), status = get('status');
  const noteList = get('notes'), empty = get('empty');
  let data = null, center = '', model = { nodes: [], edges: [] }, hover, message = '';
  let width = 0, height = 0, ratio = 1, scale = 1, offsetX = 0, offsetY = 0, frame;
  const pointers = new Map();
  let dragged = false, startPoint;

  function repaint() {
    if (frame !== undefined || root.classList.contains('hidden')) return;
    frame = requestAnimationFrame(() => { frame = undefined; draw(); });
  }
  const point = node => ({ x: node.x * scale + offsetX, y: node.y * scale + offsetY });
  const radius = node => Math.min(10, (2.5 + Math.sqrt(node.neighbors.size)) * Math.sqrt(scale)) + (node.path === center ? 3 : 0);

  function draw() {
    if (!context || !width || !height) return;
    const colors = getComputedStyle(canvas.parentElement);
    const accent = getComputedStyle(get('fit')).color;
    const muted = getComputedStyle(status).color;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    for (const { source, target } of model.edges) {
      const a = point(source), b = point(target);
      if (Math.max(a.x, b.x) < 0 || Math.min(a.x, b.x) > width || Math.max(a.y, b.y) < 0 || Math.min(a.y, b.y) > height) continue;
      const active = source === hover || target === hover || source.path === center || target.path === center;
      const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
      context.strokeStyle = active ? accent : colors.borderColor;
      context.lineWidth = active ? 1.6 : 1;
      context.beginPath();
      context.moveTo(a.x, a.y);
      context.lineTo(b.x, b.y);
      context.stroke();
      if (active && length > 22) {
        const angle = Math.atan2(dy, dx), end = radius(target) + 2;
        const x = b.x - Math.cos(angle) * end, y = b.y - Math.sin(angle) * end;
        context.beginPath();
        context.moveTo(x - 6 * Math.cos(angle + .45), y - 6 * Math.sin(angle + .45));
        context.lineTo(x, y);
        context.lineTo(x - 6 * Math.cos(angle - .45), y - 6 * Math.sin(angle - .45));
        context.stroke();
      }
    }
    const labels = new Set();
    context.font = '12px system-ui, sans-serif';
    for (const node of model.nodes) {
      const { x, y } = point(node), size = radius(node);
      if (x < -15 || x > width + 15 || y < -15 || y > height + 15) continue;
      const active = node === hover || node.path === center;
      context.fillStyle = node.neighbors.size || active ? accent : muted;
      context.globalAlpha = hover && !active && !hover.neighbors.has(node) ? .42 : 1;
      context.beginPath();
      context.arc(x, y, Math.max(1.5, size), 0, Math.PI * 2);
      context.fill();
      const labelCell = Math.floor(x / 115) + ':' + Math.floor(y / 23);
      if (active || (scale >= .66 && !labels.has(labelCell))) {
        labels.add(labelCell);
        context.fillStyle = colors.color;
        context.fillText(node.label, Math.min(Math.max(4, x + size + 5), Math.max(4, width - 115)), y + 4, Math.min(150, width - 8));
      }
    }
    context.globalAlpha = 1;
  }

  function fit() {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const node of model.nodes) {
      left = Math.min(left, node.x); right = Math.max(right, node.x);
      top = Math.min(top, node.y); bottom = Math.max(bottom, node.y);
    }
    if (model.nodes.length && width && height) {
      scale = Math.min(1.45, Math.max(1, width - 96) / Math.max(1, right - left), Math.max(1, height - 100) / Math.max(1, bottom - top));
      offsetX = (width - (left + right) * scale) / 2;
      offsetY = (height - (top + bottom) * scale) / 2;
    }
    repaint();
  }
  function measure() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || (width === rect.width && height === rect.height && ratio === devicePixelRatio)) return;
    width = rect.width; height = rect.height; ratio = devicePixelRatio;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    fit();
  }
  new ResizeObserver(measure).observe(canvas);
  new MutationObserver(repaint).observe(document.documentElement, { attributeFilter: ['data-theme', 'data-accent'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);

  function renderList() {
    if (!noteList.open) return;
    const list = get('note-list');
    const items = model.nodes.toSorted((a, b) => a.label.localeCompare(b.label, 'it', { numeric: true }));
    const fragment = document.createDocumentFragment();
    for (const node of items) {
      const item = document.createElement('li'), button = document.createElement('button');
      button.type = 'button';
      button.textContent = node.label;
      const slash = node.path.lastIndexOf('/');
      if (slash >= 0) {
        const folder = document.createElement('small');
        folder.textContent = node.path.slice(0, slash);
        button.append(folder);
      }
      button.onclick = () => openNote(node);
      item.append(button);
      fragment.append(item);
    }
    list.replaceChildren(fragment);
  }

  function render() {
    let nodes = data?.nodes || [];
    const edges = data?.edges || [];
    const connected = new Set(edges.flatMap(edge => [edge.from, edge.to]));
    if (center) {
      const nearby = new Set([center]);
      for (const { from, to } of edges) {
        if (from === center) nearby.add(to);
        if (to === center) nearby.add(from);
      }
      nodes = nodes.filter(node => nearby.has(node.path));
    }
    if (!isolated.checked) nodes = nodes.filter(node => node.path === center || connected.has(node.path));
    const query = search.value.trim().toLocaleLowerCase('it');
    if (query) nodes = nodes.filter(node => node.path.toLocaleLowerCase('it').includes(query));
    model = graphLayout(nodes, edges);
    hover = undefined;
    const { nodes: visible, edges: visibleLinks } = model;
    status.textContent = data
      ? `${visible.length} ${visible.length === 1 ? 'nota' : 'note'} · ${visibleLinks.length} ${visibleLinks.length === 1 ? 'collegamento' : 'collegamenti'}`
      : '';
    empty.textContent = message || (query ? 'Nessuna nota corrispondente' : 'Nessuna nota da mostrare');
    empty.classList.toggle('hidden', model.nodes.length > 0);
    noteList.classList.toggle('hidden', !model.nodes.length);
    renderList();
    measure();
    fit();
  }

  function zoom(factor, x = width / 2, y = height / 2) {
    const next = Math.max(.008, Math.min(4, scale * factor));
    const change = next / scale;
    offsetX = x - (x - offsetX) * change;
    offsetY = y - (y - offsetY) * change;
    scale = next;
    repaint();
  }
  const eventPoint = event => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  function nodeAt(position) {
    let closest, distance = Infinity;
    for (const node of model.nodes) {
      const screen = point(node);
      const gap = Math.hypot(position.x - screen.x, position.y - screen.y);
      if (gap <= Math.max(10, radius(node) + 4) && gap < distance) { closest = node; distance = gap; }
    }
    return closest;
  }
  const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const location = eventPoint(event);
    if (!pointers.size) { dragged = false; startPoint = location; }
    pointers.set(event.pointerId, location);
    if (pointers.size > 1) dragged = true;
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    const location = eventPoint(event), previous = pointers.get(event.pointerId);
    if (!previous) {
      if (event.pointerType === 'mouse') {
        hover = nodeAt(location);
        canvas.title = hover?.path || '';
        canvas.style.cursor = hover ? 'pointer' : '';
        repaint();
      }
      return;
    }
    const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
    pointers.set(event.pointerId, location);
    if (other) {
      const before = midpoint(previous, other), after = midpoint(location, other);
      const distance = Math.hypot(previous.x - other.x, previous.y - other.y);
      if (distance) zoom(Math.hypot(location.x - other.x, location.y - other.y) / distance, before.x, before.y);
      offsetX += after.x - before.x; offsetY += after.y - before.y;
    } else {
      if (!dragged && Math.hypot(location.x - startPoint.x, location.y - startPoint.y) < 5) return;
      dragged = true;
      offsetX += location.x - previous.x; offsetY += location.y - previous.y;
    }
    hover = undefined;
    canvas.style.cursor = 'grabbing';
    repaint();
  });
  function release(event) {
    if (!pointers.delete(event.pointerId) || pointers.size) return;
    canvas.style.cursor = '';
    if (!dragged && event.type === 'pointerup') {
      const node = nodeAt(eventPoint(event));
      if (node) openNote(node);
    }
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('lostpointercapture', release);
  canvas.addEventListener('pointerleave', () => { hover = undefined; repaint(); });
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    const { x, y } = eventPoint(event);
    zoom(Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * .009), x, y);
  }, { passive: false });
  canvas.addEventListener('keydown', event => {
    const movement = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[event.key];
    if (!movement) return;
    event.preventDefault();
    offsetX += movement[0]; offsetY += movement[1];
    repaint();
  });
  search.oninput = () => { if (search.value.trim()) noteList.open = true; render(); };
  isolated.onchange = render;
  noteList.ontoggle = renderList;
  get('fit').onclick = fit;
  get('zoom-in').onclick = () => zoom(1.35);
  get('zoom-out').onclick = () => zoom(1 / 1.35);

  return {
    loading(path) {
      center = path;
      data = null;
      search.value = '';
      noteList.open = false;
      message = 'Caricamento del grafo…';
      get('context').classList.toggle('hidden', !center);
      get('context').textContent = center.split('/').at(-1).replace(/\.(md|markdown)$/i, '');
      get('global').classList.toggle('hidden', !center);
      render();
    },
    show(graph) { data = graph; message = ''; render(); },
    error(text) { data = null; message = text; render(); }
  };
}
