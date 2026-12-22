// ── editor.js ─────────────────────────────────────────────────────────────────
// Layer-based card editor with: text layers, image layers, paint brush.
// Depends on: utils.js, state.js, ui.js

const editor = {
    cardIndex: -1,
    baseImage: null,
    layers: [],        // text + image layers
    activeLayer: 0,
    dragging: null,
    _tainted: false,
    tool: 'move',      // 'move' | 'paint' | 'erase'
    painting: false,
    lastPaintPos: null,
    history: [],       // pila de snapshots previos (undo)
    future: [],        // pila de snapshots deshechos (redo)
    _dirty: false,     // true si hay cambios sin guardar desde que se abrió o se guardó
    _renamingLayer: null, // índice de la capa cuyo nombre se está editando (null = ninguna)
};

const EDITOR_HISTORY_LIMIT = 30;
let _historyDebounceTimer = null;

// Clona una capa para el historial: para imágenes basta un shallow clone,
// el HTMLImageElement (imgEl) se reutiliza tal cual porque su contenido nunca
// muta en sitio, solo cambian propiedades numéricas (x/y/w/h/rotation/opacity).
// Para capas de pintura SÍ hay que clonar el canvas de verdad (drawImage a un
// canvas nuevo, síncrono) — si no, el snapshot compartiría el mismo canvas que
// se sigue pintando encima, y el undo/redo no tendría nada que restaurar.
function cloneLayerForHistory(L) {
    if (L.type === 'paint' && L.canvas) {
        const c = document.createElement('canvas');
        c.width = L.canvas.width; c.height = L.canvas.height;
        c.getContext('2d').drawImage(L.canvas, 0, 0);
        return { ...L, canvas: c };
    }
    return { ...L };
}

function editorSnapshotState() {
    return {
        layers: editor.layers.map(cloneLayerForHistory),
        activeLayer: editor.activeLayer,
    };
}

// Registra el estado ACTUAL en el historial, antes de aplicar un cambio.
// Cualquier acción nueva invalida la pila de redo (future).
function editorPushHistory() {
    editor.history.push(editorSnapshotState());
    if (editor.history.length > EDITOR_HISTORY_LIMIT) editor.history.shift();
    editor.future = [];
    editor._dirty = true;
}

// Para inputs/sliders que disparan muchos eventos seguidos (arrastrar un
// slider, teclear en un campo de texto): solo se registra UN snapshot al
// principio de la ráfaga, no uno por cada evento — así un undo deshace el
// cambio completo, no letra a letra o grado a grado.
function editorPushHistoryDebounced() {
    if (_historyDebounceTimer === null) editorPushHistory();
    clearTimeout(_historyDebounceTimer);
    _historyDebounceTimer = setTimeout(() => { _historyDebounceTimer = null; }, 600);
}

function editorRestoreSnapshot(snap) {
    // Clonar de nuevo al restaurar: si no, el propio snapshot guardado en la
    // pila de historial/future quedaría compartiendo el mismo objeto canvas
    // que editor.layers, y seguir pintando lo mutaría también retroactivamente.
    editor.layers = snap.layers.map(cloneLayerForHistory);
    editor.activeLayer = Math.min(snap.activeLayer, editor.layers.length-1);
    buildTabs(); syncControlsFromLayer();
    editorDraw();
}

function editorUndo() {
    if (!editor.history.length) return;
    const current = editorSnapshotState();
    const prev = editor.history.pop();
    editor.future.push(current);
    editorRestoreSnapshot(prev);
}

function editorRedo() {
    if (!editor.future.length) return;
    const current = editorSnapshotState();
    const next = editor.future.pop();
    editor.history.push(current);
    editorRestoreSnapshot(next);
}

// ── Layer factories ───────────────────────────────────────────────────────────
function makeLayer(label, text='', x=50, y=50) {
    return { type:'text', label, text, x, y, maxW:80, size:24, font:'sans-serif',
             color:'#000000', bold:false, italic:false, align:'left', // 'left'|'center'|'right'
             bgEnabled:false, bgColor:'#ffffff', bgOpacity:0.8,
             boxW:null, boxH:null, // null = tamaño automático (ajustado al texto); número = % manual fijado con los handles
             locked:false, hidden:false };
}

function makeImageLayer(label, imgEl, x=10, y=10, w=40, h=40) {
    return { type:'image', label, imgEl, x, y, w, h, opacity:1.0, rotation:0, locked:false, hidden:false };
}

// Capa de pintura: un canvas del tamaño real del arte (mismo espacio que
// editor.baseImage), que se dibuja en SU posición dentro de editor.layers —
// a diferencia del antiguo editor.paintCanvas fijo, ahora sí se puede
// reordenar (▲▼) para pintar por delante o por detrás de otras capas.
function makePaintCanvasEl() {
    const W = editor.baseImage?.naturalWidth  || 480;
    const H = editor.baseImage?.naturalHeight || 680;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    return c;
}
function makePaintLayer(label, canvas) {
    return { type:'paint', label, canvas: canvas || makePaintCanvasEl(), locked:false, hidden:false };
}

// ── Open ──────────────────────────────────────────────────────────────────────
// ── Zoom del lienzo (solo visual: no afecta a la resolución de exportación) ──
let edZoom = 1; // 1 = 100%

function editorApplyZoom() {
    const scrollEl = document.getElementById('editor-canvas-scroll');
    const canvas = document.getElementById('editor-canvas');
    if (!scrollEl || !canvas) return;
    // clientWidth ya excluye la barra de scroll vertical si aparece; usamos el
    // ancho "base" (a 100%) memorizado la primera vez para que sucesivos zooms
    // no se compongan sobre un clientWidth ya reducido por el propio scroll.
    if (!scrollEl._edBaseWidth) scrollEl._edBaseWidth = scrollEl.clientWidth;
    canvas.style.width = Math.round(scrollEl._edBaseWidth * edZoom) + 'px';
    canvas.style.height = 'auto';
    const lbl = document.getElementById('ed-zoom-val');
    if (lbl) lbl.textContent = Math.round(edZoom*100) + '%';
}

// Cambia el zoom manteniendo fijo el punto (anchorClientX/Y, en coordenadas de
// viewport) bajo el que se hace zoom — así el punto donde tenías el cursor
// (o el centro visible, si vienes de los botones +/−) sigue en su sitio en
// vez de saltar la vista a la esquina superior izquierda del canvas.
function editorZoomBy(dir, anchorClientX, anchorClientY) {
    const scrollEl = document.getElementById('editor-canvas-scroll');
    const oldZoom = edZoom;
    const newZoom = Math.max(0.5, Math.min(4, Math.round((edZoom + dir*0.25)*100)/100));
    if (!scrollEl) { edZoom = newZoom; editorApplyZoom(); return; }

    const rect = scrollEl.getBoundingClientRect();
    const ax = anchorClientX != null ? anchorClientX : rect.left + rect.width/2;
    const ay = anchorClientY != null ? anchorClientY : rect.top + rect.height/2;
    // Posición del punto de anclaje dentro del contenido total (no solo lo visible)
    const contentX = (ax - rect.left) + scrollEl.scrollLeft;
    const contentY = (ay - rect.top) + scrollEl.scrollTop;

    edZoom = newZoom;
    editorApplyZoom();

    const ratio = edZoom / oldZoom;
    scrollEl.scrollLeft = contentX*ratio - (ax - rect.left);
    scrollEl.scrollTop  = contentY*ratio - (ay - rect.top);
}

function editorZoom(dir) { editorZoomBy(dir, null, null); } // botones +/−: anclan al centro visible

function editorZoomReset() {
    edZoom = 1;
    editorApplyZoom();
    const scrollEl = document.getElementById('editor-canvas-scroll');
    if (scrollEl) { scrollEl.scrollLeft = 0; scrollEl.scrollTop = 0; }
}

function openCardEditor(idx) {
    const card = state.cards[idx];
    if (!card || card.error) return;
    editor.cardIndex = idx;
    editor.tool = 'move';
    editor.baseImage = null;
    // Cada carta se abre a zoom 100% — no tiene sentido heredar el zoom de la
    // carta anterior. También olvidamos el ancho base cacheado porque el
    // contenedor pudo cambiar de tamaño entre aperturas del modal.
    edZoom = 1;
    editor._snapGuides = null;
    editor._dirty = false;
    const scrollElReset = document.getElementById('editor-canvas-scroll');
    if (scrollElReset) scrollElReset._edBaseWidth = null;
    editor._tainted = false;
    editor.history = [];
    editor.future = [];

    if (card._editorLayers?.length) {
        // Restaurar capas — las de imagen necesitan reconstruir el HTMLImageElement;
        // las de pintura conservan su canvas tal cual (nunca se serializó a JSON,
        // sigue siendo el mismo objeto en memoria).
        editor.layers = card._editorLayers.map(L => {
            if (L.type === 'image' && L._imgSrc) {
                const img = new Image();
                img.src = L._imgSrc;
                return { ...L, imgEl: img };
            }
            return { ...L };
        });
    } else {
        editor.layers = [
            Object.assign(makeLayer('Name',   '', 7, 8),  {bold:true,  size:28}),
            Object.assign(makeLayer('Type',   '',            7, 57), {size:22}),
            Object.assign(makeLayer('Rules',  '',            7, 63), {size:20, maxW:86}),
            Object.assign(makeLayer('Flavor', '',            7, 85), {size:18, maxW:86, italic:true, color:'#333'}),
            Object.assign(makeLayer('P/T',    '',           77, 94), {bold:true, size:24}),
        ];
    }
    // Migración: cartas guardadas ANTES de que la pintura fuera una capa más
    // (campo antiguo card._paintCanvas, canvas único con posición fija por
    // debajo de todo) se convierten a una capa 'paint' al pie del stack, para
    // conservar el mismo aspecto visual que tenían.
    if (card._paintCanvas && !editor.layers.some(L => L.type === 'paint')) {
        editor.layers.unshift(makePaintLayer('Paint', card._paintCanvas));
    }
    editor.activeLayer = 0;

    document.getElementById('ed-modal-name').textContent = card.name;
    document.getElementById('editor-modal').classList.add('open');
    document.body.style.overflow = 'hidden';
    toggleLayersPanel(false);
    editorSetTool('move');
    buildTabs();
    syncControlsFromLayer();

    // Cargar imagen original
    if (!card._originalImageUrl) {
        card._originalImageUrl = card._originalPdfUrl || card.pdfImageUrl || card.imageUrlHQ || card.imageUrl;
    }
    const url = card._originalImageUrl;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        editor.baseImage = img;
        resizePaintLayersToBaseImage();
        requestAnimationFrame(() => requestAnimationFrame(() => editorDraw()));
    };
    img.onerror = () => setLog('No se pudo cargar la imagen.', 'error');
    img.src = url;

    setTimeout(() => {
        if (!editor.baseImage) {
            const img2 = new Image();
            img2.onload = () => {
                editor.baseImage = img2;
                editor._tainted = true;
                resizePaintLayersToBaseImage();
                requestAnimationFrame(() => requestAnimationFrame(() => editorDraw()));
            };
            img2.src = url + (url.includes('?') ? '&' : '?') + '_nocors=1';
        }
    }, 1500);
}

function closeCardEditor() {
    // Si hubo alguna acción registrada en el historial (mover, pintar, escribir...)
    // desde que se abrió o se guardó por última vez, avisamos antes de perderla.
    if (editor._dirty) {
        const ok = confirm(t('editor_confirm_discard'));
        if (!ok) return;
    }
    document.getElementById('editor-modal').classList.remove('open');
    document.body.style.overflow = '';
    toggleLayersPanel(false);
    editor.cardIndex = -1;
    editor.baseImage = null;
    editor._tainted  = false;
    editor.painting  = false;
    editor._dirty    = false;
}

// ── Tool selection ────────────────────────────────────────────────────────────
function editorSetAlign(align) {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'text' || L.locked) return;
    editorPushHistory();
    L.align = align;
    ['left','center','right'].forEach(a => {
        document.getElementById('ed-align-'+a)?.classList.toggle('active', a === align);
    });
    editorDraw();
}

function toggleLayersPanel(forceOpen) {
    const panel = document.getElementById('ed-layers-external');
    if (!panel) return;
    const open = typeof forceOpen === 'boolean' ? forceOpen : !panel.classList.contains('open');
    panel.classList.toggle('open', open);
}

function editorSetTool(tool) {
    editor.tool = tool;
    if (tool === 'paint' || tool === 'erase') ensureActivePaintLayer();
    ['move','paint','erase'].forEach(t => {
        document.getElementById('ed-tool-'+t)?.classList.toggle('active', t === tool);
    });
    const brushPanel = document.getElementById('ed-brush-panel');
    if (brushPanel) {
        const show = (tool === 'paint' || tool === 'erase');
        brushPanel.classList.toggle('open', show);
    }
    const canvas = document.getElementById('editor-canvas');
    if (canvas) canvas.style.cursor = tool === 'move' ? 'grab' : 'crosshair';
}

// ── Capas de pintura ────────────────────────────────────────────────────────
// Al activar Pintar/Borrar: si la capa activa ya es de pintura (y no está
// bloqueada), se sigue usando esa. Si no, se reutiliza la primera capa de
// pintura que exista en el mazo de capas (evita crear una nueva cada vez que
// se cambia de herramienta), y solo si no existe NINGUNA se crea una encima
// de la capa activa actual. No registra historial por sí sola: si de verdad
// se llega a pintar, editorPushHistory() en onDown ya cubre este cambio.
function ensureActivePaintLayer() {
    const active = editor.layers[editor.activeLayer];
    if (active?.type === 'paint' && !active.locked) return active;

    const existing = editor.layers.find(L => L.type === 'paint' && !L.locked);
    if (existing) {
        editor.activeLayer = editor.layers.indexOf(existing);
        buildTabs(); syncControlsFromLayer();
        return existing;
    }

    const insertAt = editor.activeLayer + 1;
    const n = editor.layers.filter(L => L.type === 'paint').length + 1;
    const newLayer = makePaintLayer('Paint ' + n);
    editor.layers.splice(insertAt, 0, newLayer);
    editor.activeLayer = insertAt;
    buildTabs(); syncControlsFromLayer();
    return newLayer;
}

// Reescala el canvas de cada capa de pintura si su tamaño no coincide con el
// arte base recién cargado (p.ej. una capa migrada del campo antiguo
// card._paintCanvas, o el arte de la carta cambió de resolución).
function resizePaintLayersToBaseImage() {
    if (!editor.baseImage) return;
    const W = editor.baseImage.naturalWidth  || 480;
    const H = editor.baseImage.naturalHeight || 680;
    editor.layers.forEach(L => {
        if (L.type !== 'paint' || !L.canvas) return;
        if (L.canvas.width === W && L.canvas.height === H) return;
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        c.getContext('2d').drawImage(L.canvas, 0, 0, W, H);
        L.canvas = c;
    });
}

// Limpia el CONTENIDO de todas las capas de pintura (no las elimina — para
// borrar la capa entera está "Eliminar capa"). Es el botón "Limpiar pintura"
// de la toolbar, que siempre ha limpiado toda la pintura de la carta.
function editorClearPaint() {
    const paintLayers = editor.layers.filter(L => L.type === 'paint');
    if (!paintLayers.length) return;
    editorPushHistory();
    paintLayers.forEach(L => L.canvas.getContext('2d').clearRect(0, 0, L.canvas.width, L.canvas.height));
    editorDraw();
}

// Limpia solo la capa de pintura activa (botón del panel lateral cuando hay
// una capa de pintura seleccionada).
function editorClearActivePaintLayer() {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'paint') return;
    editorPushHistory();
    L.canvas.getContext('2d').clearRect(0, 0, L.canvas.width, L.canvas.height);
    editorDraw();
}

// ── Add image layer ───────────────────────────────────────────────────────────
function editorAddImageLayer() {
    const input = document.getElementById('ed-img-file-hidden');
    if (!input) return;
    input.onchange = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            const img = new Image();
            img.onload = () => {
                editorPushHistory();
                const n = editor.layers.filter(l => l.type === 'image').length + 1;
                const layer = makeImageLayer('Img '+n, img, 10, 10, 40, 40);
                layer._imgSrc = ev.target.result; // guardar src para persistencia
                editor.layers.push(layer);
                editor.activeLayer = editor.layers.length - 1;
                buildTabs(); syncControlsFromLayer(); editorDraw();
            };
            img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
        input.value = '';
    };
    input.click();
}

// ── Tabs ──────────────────────────────────────────────────────────────────────
function buildTabs() {
    const c = document.getElementById('ed-tabs');
    c.innerHTML = '';
    // Se renderiza en orden INVERSO al array: la última capa (la que se pinta
    // al frente, encima de todas) aparece arriba de la lista — igual que en
    // Figma/Photoshop. La lógica de ▲▼ no cambia (▲ sigue subiendo el índice
    // hacia el final del array = al frente), solo el orden en que se pintan
    // las filas en el panel.
    editor.layers.map((L, i) => ({ L, i })).reverse().forEach(({ L, i }) => {
        const row = document.createElement('div');
        row.className = 'ed-layer-row' + (i === editor.activeLayer ? ' active' : '');
        if (L.hidden) row.classList.add('is-hidden');

        if (i === editor._renamingLayer) {
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'ed-layer-row-label ed-layer-row-rename';
            input.value = L.label;
            const confirmRename = () => {
                const val = input.value.trim();
                if (val && val !== L.label) {
                    editorPushHistory();
                    L.label = val;
                }
                editor._renamingLayer = null;
                buildTabs();
            };
            input.onblur = confirmRename;
            input.onkeydown = (e) => {
                if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
                else if (e.key === 'Escape') { e.preventDefault(); editor._renamingLayer = null; buildTabs(); }
            };
            input.onclick = (e) => e.stopPropagation();
            row.appendChild(input);
            c.appendChild(row);
            // Foco + selección de texto al entrar en modo edición
            setTimeout(() => { input.focus(); input.select(); }, 0);
            return; // el resto de la fila (iconos) se omite mientras se renombra
        }

        const b = document.createElement('button');
        b.className = 'ed-layer-row-label';
        const typeIcon = L.type === 'image' ? svgIcon('image', 12) : L.type === 'paint' ? svgIcon('brush', 12) : '';
        b.innerHTML = typeIcon + '<span>' + escHtml(L.label) + '</span>';
        b.onclick = () => { editor.activeLayer = i; buildTabs(); syncControlsFromLayer(); editorDraw(); };
        b.ondblclick = (e) => { e.stopPropagation(); editor.activeLayer = i; editor._renamingLayer = i; buildTabs(); };
        row.appendChild(b);

        const icons = document.createElement('div');
        icons.className = 'ed-layer-row-icons';

        const lock = document.createElement('button');
        lock.className = 'ed-tab-order-btn';
        lock.title = L.locked ? t('editor_layer_unlock_title') : t('editor_layer_lock_title');
        lock.innerHTML = svgIcon(L.locked ? 'lock' : 'unlock', 13);
        lock.onclick = (e) => { e.stopPropagation(); editorToggleLock(i); };
        icons.appendChild(lock);

        const eye = document.createElement('button');
        eye.className = 'ed-tab-order-btn';
        eye.title = L.hidden ? t('editor_layer_show_title') : t('editor_layer_hide_title');
        eye.innerHTML = svgIcon(L.hidden ? 'eye-off' : 'eye', 13);
        eye.onclick = (e) => { e.stopPropagation(); editorToggleHidden(i); };
        icons.appendChild(eye);

        // ▲▼ reordenan la capa en el array (que determina el z-index de dibujo:
        // el último elemento se pinta encima de todos los demás).
        const up = document.createElement('button');
        up.className = 'ed-tab-order-btn';
        up.title = t('editor_layer_up_title');
        up.textContent = '▲';
        up.disabled = i === editor.layers.length - 1;
        up.onclick = (e) => { e.stopPropagation(); editorMoveLayer(i, 1); };
        icons.appendChild(up);

        const down = document.createElement('button');
        down.className = 'ed-tab-order-btn';
        down.title = t('editor_layer_down_title');
        down.textContent = '▼';
        down.disabled = i === 0;
        down.onclick = (e) => { e.stopPropagation(); editorMoveLayer(i, -1); };
        icons.appendChild(down);

        row.appendChild(icons);
        c.appendChild(row);
    });
    // Mostrar panel correcto según tipo de capa activa
    const L = editor.layers[editor.activeLayer];
    const isImg = L?.type === 'image';
    const isPaint = L?.type === 'paint';
    const tp = document.getElementById('ed-text-panel');
    const ip = document.getElementById('ed-img-panel');
    const pp = document.getElementById('ed-paint-panel');
    if (tp) tp.style.display = (isImg || isPaint) ? 'none' : '';
    if (ip) ip.style.display = isImg ? '' : 'none';
    if (pp) pp.style.display = isPaint ? '' : 'none';
}

// Intercambia la capa en el índice i con su vecina (delta=+1 sube/al frente,
// delta=-1 baja/atrás). El orden del array ES el z-index: se dibuja en
// ese orden, así que el último elemento queda siempre encima visualmente.
// Duplica la capa activa (texto o imagen), desplazada un poco para que se
// note que es una copia nueva, justo por encima de la original en el z-order.
function editorDuplicateLayer() {
    const L = editor.layers[editor.activeLayer];
    if (!L) return;
    editorPushHistory();
    let copy;
    if (L.type === 'paint') {
        // Clonar el canvas de verdad: si no, la copia y el original compartirían
        // el mismo objeto y pintar en uno mutaría también el otro.
        const c = document.createElement('canvas');
        c.width = L.canvas.width; c.height = L.canvas.height;
        c.getContext('2d').drawImage(L.canvas, 0, 0);
        copy = { ...L, canvas: c, label: L.label + ' copy', locked: false };
    } else {
        copy = { ...L };
        copy.label = L.label + ' copy';
        copy.x = Math.min(95, L.x + 3);
        copy.y = Math.min(95, L.y + 3);
        copy.locked = false; // una copia nunca nace bloqueada, para poder ajustarla al momento
    }
    editor.layers.splice(editor.activeLayer + 1, 0, copy);
    editor.activeLayer = editor.activeLayer + 1;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

function editorMoveLayer(i, delta) {
    const j = i + delta;
    if (j < 0 || j >= editor.layers.length) return;
    editorPushHistory();
    [editor.layers[i], editor.layers[j]] = [editor.layers[j], editor.layers[i]];
    if (editor.activeLayer === i) editor.activeLayer = j;
    else if (editor.activeLayer === j) editor.activeLayer = i;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

function editorToggleLock(i) {
    const L = editor.layers[i]; if (!L) return;
    editorPushHistory();
    L.locked = !L.locked;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

function editorToggleHidden(i) {
    const L = editor.layers[i]; if (!L) return;
    editorPushHistory();
    L.hidden = !L.hidden;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

// ── Sync controls ↔ layer ─────────────────────────────────────────────────────
function syncControlsFromLayer() {
    const L = editor.layers[editor.activeLayer]; if (!L) return;
    const g = id => document.getElementById(id);
    if (!g('ed-text')) return;

    if (L.type === 'text') {
        g('ed-text').value        = L.text;
        g('ed-font').value        = L.font;
        g('ed-size').value        = L.size;
        g('ed-color').value       = L.color;
        g('ed-color-hex').value   = L.color;
        g('ed-bold').checked      = L.bold;
        g('ed-italic').checked    = L.italic;
        g('ed-bg-toggle').checked = L.bgEnabled;
        g('ed-bg-color').value    = L.bgColor;
        g('ed-bg-hex').value      = L.bgColor;
        g('ed-bg-opacity').value  = L.bgOpacity;
        if (g('ed-bg-opacity-val')) g('ed-bg-opacity-val').textContent = Math.round(L.bgOpacity*100)+'%';
        g('ed-x').value = L.x;
        g('ed-y').value = L.y;
        g('ed-w').value = L.maxW;
        if (g('ed-x-val')) g('ed-x-val').textContent = parseFloat(L.x).toFixed(1)+'%';
        if (g('ed-y-val')) g('ed-y-val').textContent = parseFloat(L.y).toFixed(1)+'%';
        if (g('ed-w-val')) g('ed-w-val').textContent = parseFloat(L.maxW).toFixed(0)+'%';
        // Bloqueada: los sliders de posición/tamaño se deshabilitan (el resto del
        // panel — texto, fuente, color — sigue editable aunque esté bloqueada).
        ['ed-x','ed-y','ed-w'].forEach(id => { if (g(id)) g(id).disabled = L.locked; });
        ['left','center','right'].forEach(a => {
            document.getElementById('ed-align-'+a)?.classList.toggle('active', a === (L.align||'left'));
        });
    } else if (L.type === 'image') {
        if (g('ed-ix')) { g('ed-ix').value = L.x; g('ed-ix-val').textContent = L.x.toFixed(1)+'%'; }
        if (g('ed-iy')) { g('ed-iy').value = L.y; g('ed-iy-val').textContent = L.y.toFixed(1)+'%'; }
        if (g('ed-iw')) { g('ed-iw').value = L.w; g('ed-iw-val').textContent = L.w.toFixed(0)+'%'; }
        if (g('ed-ih')) { g('ed-ih').value = L.h; g('ed-ih-val').textContent = L.h.toFixed(0)+'%'; }
        if (g('ed-io')) { g('ed-io').value = L.opacity; g('ed-io-val').textContent = Math.round(L.opacity*100)+'%'; }
        if (g('ed-irot')) { g('ed-irot').value = L.rotation||0; g('ed-irot-val').textContent = Math.round(L.rotation||0)+'°'; }
        syncAspectLockButton();
        ['ed-ix','ed-iy','ed-iw','ed-ih','ed-irot'].forEach(id => { if (g(id)) g(id).disabled = L.locked; });
        // Limpiar el selector de archivo al mostrar una capa de imagen distinta:
        // si no, se ve el nombre del último archivo subido aunque no corresponda
        // a la imagen actual de esta capa.
        if (g('ed-img-file')) g('ed-img-file').value = '';
    }
}

function syncLayerFromControls() {
    const L = editor.layers[editor.activeLayer]; if (!L) return;
    editorPushHistoryDebounced();
    if (L.type === 'text') {
        L.text      = document.getElementById('ed-text').value;
        L.font      = document.getElementById('ed-font').value;
        L.size      = parseInt(document.getElementById('ed-size').value)||18;
        L.color     = document.getElementById('ed-color').value;
        L.bold      = document.getElementById('ed-bold').checked;
        L.italic    = document.getElementById('ed-italic').checked;
        L.bgEnabled = document.getElementById('ed-bg-toggle').checked;
        L.bgColor   = document.getElementById('ed-bg-color').value;
        L.bgOpacity = parseFloat(document.getElementById('ed-bg-opacity').value);
        L.x         = parseFloat(document.getElementById('ed-x').value);
        L.y         = parseFloat(document.getElementById('ed-y').value);
        L.maxW      = parseFloat(document.getElementById('ed-w').value);
    } else if (L.type === 'image') {
        L.x       = parseFloat(document.getElementById('ed-ix')?.value || L.x);
        L.y       = parseFloat(document.getElementById('ed-iy')?.value || L.y);
        L.w       = parseFloat(document.getElementById('ed-iw')?.value || L.w);
        L.h       = parseFloat(document.getElementById('ed-ih')?.value || L.h);
        L.opacity = parseFloat(document.getElementById('ed-io')?.value || L.opacity);
        L.rotation = parseFloat(document.getElementById('ed-irot')?.value || L.rotation || 0);
    }
    editorDraw();
}

function editorNudgeRotation(deltaDeg, reset=false) {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'image' || L.locked) return;
    editorPushHistory();
    L.rotation = reset ? 0 : (((L.rotation||0)+deltaDeg)%360+360)%360;
    syncControlsFromLayer();
    editorDraw();
}

function editorResetTextBox() {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'text') return;
    editorPushHistory();
    L.boxW = null; L.boxH = null;
    editorDraw();
}

// ── C2: Reset de la transformación de una capa de imagen ──────────────────────
// Restaura x/y/ancho/alto/rotación/opacidad a los valores por defecto con los
// que se crea una capa de imagen nueva — NO borra la capa ni la imagen subida.
function editorResetImageTransform() {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'image' || L.locked) return;
    editorPushHistory();
    L.x = 10; L.y = 10; L.w = 40; L.h = 40; L.opacity = 1.0; L.rotation = 0;
    if (L.aspectLocked) L._aspectRatio = L.w / L.h;
    syncControlsFromLayer();
    editorDraw();
}

// ── C3: Bloqueo de relación de aspecto (icono de cadena) ──────────────────────
// Guarda el ratio ancho/alto actual en L._aspectRatio; mientras L.aspectLocked
// esté activo, mover el slider de Ancho o Alto recalcula el otro (ver listeners
// de ed-iw/ed-ih), y arrastrar los handles de resize se comporta como con Shift
// (ver drag.shift en el mousedown de resize).
function editorToggleAspectLock() {
    const L = editor.layers[editor.activeLayer];
    if (!L || L.type !== 'image') return;
    L.aspectLocked = !L.aspectLocked;
    if (L.aspectLocked) L._aspectRatio = (L.h > 0) ? (L.w / L.h) : 1;
    syncAspectLockButton();
}
function syncAspectLockButton() {
    const L = editor.layers[editor.activeLayer];
    const btn = document.getElementById('ed-aspect-lock');
    if (btn) btn.classList.toggle('active', !!(L && L.type === 'image' && L.aspectLocked));
}

// ── Add / Remove text layers ──────────────────────────────────────────────────
function editorAddLayer() {
    editorPushHistory();
    editor.layers.push(makeLayer('Layer '+(editor.layers.length+1), 'Nuevo texto', 10, 40));
    editor.activeLayer = editor.layers.length - 1;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}
function editorRemoveLayer() {
    if (editor.layers.length <= 1) return;
    editorPushHistory();
    editor.layers.splice(editor.activeLayer, 1);
    editor.activeLayer = Math.max(0, editor.activeLayer - 1);
    // Limpiar el selector de archivo: si no, el navegador conserva el nombre/
    // archivo anterior seleccionado aunque la capa (y su imagen) ya no exista.
    const imgFile = document.getElementById('ed-img-file');
    if (imgFile) imgFile.value = '';
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

// ── Draw ──────────────────────────────────────────────────────────────────────
let _manaFontReady = false;
function ensureManaFontLoaded(cb) {
    if (_manaFontReady || !window.document?.fonts) { cb(); return; }
    document.fonts.load('16px mana').then(() => {
        _manaFontReady = true;
        cb();
    }).catch(() => cb()); // si falla la carga, seguimos (se verá texto literal de fallback)
}

function editorDraw() {
    const canvas = document.getElementById('editor-canvas');
    if (!canvas || !editor.baseImage) return;
    if (!_manaFontReady) { ensureManaFontLoaded(editorDraw); return; }
    drawLayers(canvas, true);
    editorDrawSnapGuides(canvas);
    editorApplyZoom();
}

// Dibuja las líneas guía de alineación (verde punteado), si hay alguna activa
// en este frame (ver editorApplySnapMove / editorApplySnapResize).
function editorDrawSnapGuides(canvas) {
    const g = editor._snapGuides;
    if (!g || (g.v == null && g.h == null)) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.save();
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = Math.max(1, H*0.0018);
    ctx.setLineDash([6,4]);
    if (g.v != null) {
        const x = (g.v/100)*W;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    if (g.h != null) {
        const y = (g.h/100)*H;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    ctx.restore();
}

// Radio de los handles de resize, relativo al alto del canvas (compartido entre
// el dibujado en drawLayers y el hit-test del drag en initEditorDrag).
const EDITOR_HANDLE_R_FRAC = 0.014;

function drawResizeHandles(ctx, ix, iy, iw, ih, H) {
    const r = Math.max(6, H*EDITOR_HANDLE_R_FRAC);
    ctx.setLineDash([]);
    [[ix,iy], [ix+iw,iy], [ix,iy+ih], [ix+iw,iy+ih]].forEach(([hx,hy]) => {
        ctx.beginPath();
        ctx.arc(hx, hy, r, 0, Math.PI*2);
        ctx.fillStyle = '#f59e0b';
        ctx.fill();
        ctx.lineWidth = Math.max(1, H*0.0015);
        ctx.strokeStyle = '#1a1a1a';
        ctx.stroke();
    });
}

// ── Guías de alineación (snapping) ──────────────────────────────────────────
const SNAP_THRESHOLD_PCT = 1.4; // % del canvas; distancia máxima para "enganchar"

// Caja (en % del canvas) de una capa, para comparar bordes/centros con otras.
function editorLayerBoxPct(L, NW, NH) {
    if (L.type === 'image') {
        return { left:L.x, top:L.y, right:L.x+L.w, bottom:L.y+L.h, centerX:L.x+L.w/2, centerY:L.y+L.h/2 };
    }
    // texto: usamos la caja cacheada por drawLayers (auto o fijada a mano), convertida a %
    const w = (L._boxPxW||0)/NW*100, h = (L._boxPxH||0)/NH*100;
    return { left:L.x, top:L.y, right:L.x+w, bottom:L.y+h, centerX:L.x+w/2, centerY:L.y+h/2 };
}

// Puntos candidatos de snap en cada eje: bordes/centro de la carta + de todas
// las demás capas visibles (excluyendo la que se está moviendo/redimensionando).
function editorSnapTargets(excludeIndex, NW, NH) {
    const xs = [0, 50, 100], ys = [0, 50, 100]; // bordes y centro de la carta
    editor.layers.forEach((L, i) => {
        if (i === excludeIndex) return;
        const visible = (L.type === 'text' ? L.text.trim() : L.imgEl?.complete) && !L.hidden;
        if (!visible) return;
        const b = editorLayerBoxPct(L, NW, NH);
        xs.push(b.left, b.centerX, b.right);
        ys.push(b.top, b.centerY, b.bottom);
    });
    return { xs, ys };
}

function snapClosest(value, candidates) {
    let best = null, bestDist = SNAP_THRESHOLD_PCT;
    for (const c of candidates) {
        const d = Math.abs(value - c);
        if (d < bestDist) { bestDist = d; best = c; }
    }
    return best;
}

// Ajusta L.x/L.y (ya con la posición propuesta del arrastre) al punto de snap
// más cercano en cada eje, comparando los tres bordes relevantes (izq/centro/
// der, arriba/centro/abajo) de la propia capa. Actualiza editor._snapGuides
// con las líneas a dibujar (o las borra si no hay match).
function editorApplySnapMove(L, NW, NH) {
    const box = editorLayerBoxPct(L, NW, NH);
    const { xs, ys } = editorSnapTargets(editor.activeLayer, NW, NH);
    let bestXDelta = null, bestXDist = SNAP_THRESHOLD_PCT, bestXVal = null;
    for (const cand of [box.left, box.centerX, box.right]) {
        const snapped = snapClosest(cand, xs);
        if (snapped !== null) {
            const d = Math.abs(snapped-cand);
            if (d < bestXDist) { bestXDist = d; bestXDelta = snapped-cand; bestXVal = snapped; }
        }
    }
    let bestYDelta = null, bestYDist = SNAP_THRESHOLD_PCT, bestYVal = null;
    for (const cand of [box.top, box.centerY, box.bottom]) {
        const snapped = snapClosest(cand, ys);
        if (snapped !== null) {
            const d = Math.abs(snapped-cand);
            if (d < bestYDist) { bestYDist = d; bestYDelta = snapped-cand; bestYVal = snapped; }
        }
    }
    if (bestXDelta !== null) L.x += bestXDelta;
    if (bestYDelta !== null) L.y += bestYDelta;
    editor._snapGuides = { v: bestXVal, h: bestYVal };
}

// Igual que arriba pero para resize: solo la esquina que se está arrastrando
// activamente necesita enganchar, no toda la caja.
function editorApplySnapResize(handle, nx, ny, nw, nh, NW, NH) {
    const { xs, ys } = editorSnapTargets(editor.activeLayer, NW, NH);
    let px, py;
    if (handle === 'se') { px = nx+nw; py = ny+nh; }
    else if (handle === 'nw') { px = nx; py = ny; }
    else if (handle === 'ne') { px = nx+nw; py = ny; }
    else { px = nx; py = ny+nh; } // 'sw'

    const snappedX = snapClosest(px, xs);
    const snappedY = snapClosest(py, ys);
    const dx = snappedX !== null ? snappedX-px : 0;
    const dy = snappedY !== null ? snappedY-py : 0;
    if (handle === 'se') { nw += dx; nh += dy; }
    else if (handle === 'nw') { nx += dx; ny += dy; nw -= dx; nh -= dy; }
    else if (handle === 'ne') { ny += dy; nw += dx; nh -= dy; }
    else { nx += dx; nw -= dx; nh += dy; } // 'sw'

    editor._snapGuides = { v: snappedX, h: snappedY };
    return { nx, ny, nw, nh };
}

function drawLayers(canvas, showSelection) {
    const ctx = canvas.getContext('2d');
    const NW = editor.baseImage.naturalWidth  || 480;
    const NH = editor.baseImage.naturalHeight || 680;
    if (canvas.width !== NW || canvas.height !== NH) {
        canvas.width = NW; canvas.height = NH;
    }
    const W = canvas.width, H = canvas.height;

    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(editor.baseImage, 0, 0, W, H);

    editor.layers.forEach((L, i) => {
        ctx.save();
        const isActive = showSelection && i === editor.activeLayer;
        if (L.hidden) { ctx.restore(); return; }

        if (L.type === 'paint') {
            ctx.drawImage(L.canvas, 0, 0, W, H);
            if (isActive) {
                // Borde discreto en todo el lienzo para saber que esta es la
                // capa de pintura activa (no tiene handles de mover/redimensionar).
                ctx.strokeStyle = '#f59e0b';
                ctx.lineWidth = Math.max(1.5, H*0.002);
                ctx.setLineDash([8,5]);
                ctx.strokeRect(1, 1, W-2, H-2);
                ctx.setLineDash([]);
            }

        } else if (L.type === 'image') {
            if (!L.imgEl?.complete || !L.imgEl.naturalWidth) { ctx.restore(); return; }
            const ix = (L.x/100)*W, iy = (L.y/100)*H;
            const iw = (L.w/100)*W, ih = (L.h/100)*H;
            const cx = ix+iw/2, cy = iy+ih/2;
            const rot = (L.rotation||0) * Math.PI/180;
            // Todo lo que sigue se dibuja en el espacio local de la capa (origen en su
            // centro, sin rotar); trasladar+rotar aquí hace que drawImage, el borde de
            // selección y los handles giren juntos como un único bloque rígido.
            ctx.translate(cx, cy);
            ctx.rotate(rot);
            ctx.globalAlpha = L.opacity;
            ctx.drawImage(L.imgEl, -iw/2, -ih/2, iw, ih);
            ctx.globalAlpha = 1;
            if (isActive) {
                ctx.strokeStyle = '#f59e0b';
                ctx.lineWidth = Math.max(1.5, H*0.002);
                ctx.setLineDash([5,3]);
                ctx.strokeRect(-iw/2, -ih/2, iw, ih);
                ctx.setLineDash([]);
                drawResizeHandles(ctx, -iw/2, -ih/2, iw, ih, H);
                // Handle de rotación: vara + punto verde sobre el borde superior
                const rh = Math.max(18, H*0.03);
                ctx.beginPath();
                ctx.moveTo(0, -ih/2);
                ctx.lineTo(0, -ih/2-rh);
                ctx.strokeStyle = '#f59e0b';
                ctx.lineWidth = Math.max(1.5, H*0.002);
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(0, -ih/2-rh, Math.max(6,H*EDITOR_HANDLE_R_FRAC), 0, Math.PI*2);
                ctx.fillStyle = '#22c55e';
                ctx.fill();
                ctx.lineWidth = Math.max(1, H*0.0015);
                ctx.strokeStyle = '#1a1a1a';
                ctx.stroke();
            }

        } else if (L.type === 'text') {
            if (!L.text.trim()) { ctx.restore(); return; }
            const fontParts = [L.italic?'italic':'', L.bold?'bold':'', L.size+'px', L.font].filter(Boolean);
            const textFont = fontParts.join(' ');
            const manaFont = L.size + 'px mana';
            ctx.font = textFont;
            ctx.textBaseline = 'top';
            const x    = (L.x/100)*W;
            const y    = (L.y/100)*H;
            const maxW = (L.maxW/100)*W;
            const lh   = L.size * 1.4;
            const lines = layoutManaText(ctx, L.text, maxW, textFont, manaFont, L.size);
            if (!lines.length || lines.every(l => !l.length)) { ctx.restore(); return; }
            const lineWidths = lines.map(atoms => atoms.reduce((s,a) => s+a.w, 0));
            const textW = Math.min(Math.max(...lineWidths, 0), maxW);
            const autoBoxW = textW + 8, autoBoxH = lines.length*lh + 6;
            // Si el usuario ha arrastrado los handles, boxW/boxH quedan fijados
            // manualmente (en % del canvas) en vez de recalcularse del texto.
            const boxW = L.boxW != null ? (L.boxW/100)*W : autoBoxW;
            const boxH = L.boxH != null ? (L.boxH/100)*H : autoBoxH;
            // Cacheado en px para que el hit-test de los handles (handleAt) no
            // tenga que repetir el layout de texto en cada movimiento del mouse.
            L._boxPxW = boxW; L._boxPxH = boxH;
            if (L.bgEnabled) {
                ctx.fillStyle = hexToRgba(L.bgColor, L.bgOpacity);
                ctx.fillRect(x-4, y-3, boxW, boxH);
            }
            const manualBox = L.boxW != null || L.boxH != null;
            if (manualBox) { ctx.save(); ctx.beginPath(); ctx.rect(x-4, y-3, boxW, boxH); ctx.clip(); }
            lines.forEach((atoms, li) => {
                const usableW = boxW - 8; // boxW incluye +8 de relleno (4px por lado)
                let cx = x;
                if (L.align === 'center') cx = x + (usableW - lineWidths[li]) / 2;
                else if (L.align === 'right') cx = x + (usableW - lineWidths[li]);
                const cy = y + li*lh;
                atoms.forEach(a => {
                    if (a.kind === 'symbol') {
                        drawManaSymbolAtom(ctx, a.parsed, cx, cy, manaFont, L.color);
                    } else if (a.kind === 'word') {
                        ctx.font = textFont;
                        ctx.fillStyle = L.color;
                        ctx.fillText(a.str, cx, cy);
                    }
                    cx += a.w;
                });
            });
            if (manualBox) ctx.restore();
            if (isActive) {
                ctx.strokeStyle = '#f59e0b';
                ctx.lineWidth = Math.max(1.5, H*0.002);
                ctx.setLineDash([5,3]);
                ctx.strokeRect(x-4, y-3, boxW, boxH);
                ctx.setLineDash([]);
                drawResizeHandles(ctx, x-4, y-3, boxW, boxH, H);
            }
        }
        ctx.restore();
    });
}

// ── Símbolos de maná (mana-font) ────────────────────────────────────────────
// Codepoints del font "mana" (andrewgioia/mana, cheatsheet oficial). Cubre
// colores básicos, incoloro, genéricos 0-20, X/Y/Z, nieve, tap/untap.
// Híbridos ({W/U}) y phyrexian ({W/P}) no tienen glifo dedicado aquí todavía
// y se dejan como texto literal (ver tokenizeManaLine).
const MANA_GLYPH = {
    w:'\ue600', u:'\ue601', b:'\ue602', r:'\ue603', g:'\ue604', c:'\ue904',
    x:'\ue615', y:'\ue616', z:'\ue617', s:'\ue619', t:'\ue61a', q:'\ue61b',
    0:'\ue605', 1:'\ue606', 2:'\ue607', 3:'\ue608', 4:'\ue609', 5:'\ue60a',
    6:'\ue60b', 7:'\ue60c', 8:'\ue60d', 9:'\ue60e', 10:'\ue60f', 11:'\ue610',
    12:'\ue611', 13:'\ue612', 14:'\ue613', 15:'\ue614', 16:'\ue62a', 17:'\ue62b',
    18:'\ue62c', 19:'\ue62d', 20:'\ue62e',
};
// Colores estándar de los pips de maná (convención MTG); genéricos/tap en gris.
const MANA_COLOR = {
    w:'#F8F6D8', u:'#0E68AB', b:'#150B00', r:'#D3202A', g:'#00733E', c:'#CCC2C0',
    s:'#CCC2C0', x:'#CCC2C0', y:'#CCC2C0', z:'#CCC2C0', t:'#CCC2C0', q:'#CCC2C0',
};

// Trocea una línea de texto en átomos: símbolos {W}, palabras y espacios,
// preservando el orden para poder envolver (wrap) el texto mixto.
// Pares de híbrido de 2 colores: cada uno se dibuja superponiendo los DOS
// glifos de color simple que ya existen en MANA_GLYPH (no hacen falta glifos
// nuevos) — así es como el propio mana-font los compone internamente vía dos
// pseudo-elementos apilados. Datos confirmados desde el código fuente del
// proyecto (andrewgioia/mana, less/icons.less), no adivinados.
// Formato: 'primeraSegundaLetra': [colorDebajo, colorEncima]
const MANA_HYBRID_PAIRS = {
    wu:['w','u'], wb:['w','b'], ub:['u','b'], ur:['u','r'], br:['b','r'],
    bg:['b','g'], rw:['r','w'], rg:['r','g'], gw:['g','w'], gu:['g','u'],
};
const MANA_HYBRID_GENERIC_GLYPH = '\ue607'; // el "2" que se combina con un color en híbridos genéricos ({2/W} etc.)
const MANA_PHYREXIAN_GLYPH = '\ue618';      // símbolo phyrexian de un solo color ({W/P} etc.), teñido del color de maná

// Interpreta el contenido de {...} y decide cómo dibujarlo: símbolo simple,
// híbrido de 2 colores, híbrido genérico, o phyrexian de un color. Devuelve
// null si no se reconoce (p.ej. el phyrexian híbrido de 2 colores {W/U/P},
// rarísimo y sin codepoints confirmados) — en ese caso se deja como texto literal.
function parseManaSymbol(raw) {
    const key = raw.toLowerCase();
    if (MANA_GLYPH[key] !== undefined) return { kind:'plain', key };
    const parts = key.split('/');
    if (parts.length === 2) {
        const [a, b] = parts;
        if ((a === 'p') !== (b === 'p')) { // exactamente uno de los dos lados es "p"
            const color = a === 'p' ? b : a;
            if (MANA_GLYPH[color] !== undefined && color !== 'p') return { kind:'phyrexianMono', color };
        }
        if ((a === '2') !== (b === '2')) { // exactamente uno de los dos lados es el genérico "2"
            const color = a === '2' ? b : a;
            if (MANA_GLYPH[color] !== undefined) return { kind:'genericHybrid', color };
        }
        if (MANA_HYBRID_PAIRS[a+b]) return { kind:'hybrid', pair:a+b };
        if (MANA_HYBRID_PAIRS[b+a]) return { kind:'hybrid', pair:b+a };
    }
    return null;
}

// Dibuja un átomo de símbolo de maná (simple, híbrido, híbrido genérico o
// phyrexian) centrado en (cx, cy), usando siempre la fuente "mana".
function drawManaSymbolAtom(ctx, parsed, cx, cy, manaFont, fallbackColor) {
    ctx.font = manaFont;
    if (parsed.kind === 'plain') {
        ctx.fillStyle = MANA_COLOR[parsed.key] || fallbackColor;
        ctx.fillText(MANA_GLYPH[parsed.key], cx, cy);
    } else if (parsed.kind === 'hybrid') {
        const [below, above] = MANA_HYBRID_PAIRS[parsed.pair];
        ctx.fillStyle = MANA_COLOR[below];
        ctx.fillText(MANA_GLYPH[below], cx, cy);
        ctx.fillStyle = MANA_COLOR[above];
        ctx.fillText(MANA_GLYPH[above], cx, cy);
    } else if (parsed.kind === 'genericHybrid') {
        ctx.fillStyle = '#CCC2C0'; // gris genérico, igual que el resto de símbolos incoloros
        ctx.fillText(MANA_HYBRID_GENERIC_GLYPH, cx, cy);
        ctx.fillStyle = MANA_COLOR[parsed.color];
        ctx.fillText(MANA_GLYPH[parsed.color], cx, cy);
    } else if (parsed.kind === 'phyrexianMono') {
        ctx.fillStyle = MANA_COLOR[parsed.color] || fallbackColor;
        ctx.fillText(MANA_PHYREXIAN_GLYPH, cx, cy);
    }
}

function tokenizeManaLine(line) {
    const atoms = [];
    const re = /\{([^}]+)\}|(\s+)|(\S+)/g;
    let m;
    while ((m = re.exec(line))) {
        if (m[1] !== undefined) {
            const parsed = parseManaSymbol(m[1]);
            if (parsed) atoms.push({ kind:'symbol', parsed });
            else atoms.push({ kind:'word', str:'{'+m[1]+'}' }); // no reconocido: texto literal
        } else if (m[2] !== undefined) {
            atoms.push({ kind:'space' });
        } else if (m[3] !== undefined) {
            atoms.push({ kind:'word', str:m[3] });
        }
    }
    return atoms;
}

// Envuelve texto con símbolos de maná mezclados, midiendo cada átomo con la
// fuente que le corresponde (texto normal vs. fuente "mana").
function layoutManaText(ctx, text, maxW, textFont, manaFont, symbolSize) {
    ctx.font = textFont;
    const spaceWidth = ctx.measureText(' ').width;
    const outLines = [];
    for (const raw of text.split('\n')) {
        const atoms = tokenizeManaLine(raw);
        let cur = [], curW = 0, pendingSpace = false;
        const pushCur = () => { outLines.push(cur); cur = []; curW = 0; };
        for (const atom of atoms) {
            if (atom.kind === 'space') { pendingSpace = true; continue; }
            ctx.font = atom.kind === 'symbol' ? manaFont : textFont;
            const w = atom.kind === 'symbol' ? symbolSize : ctx.measureText(atom.str).width;
            const gap = (cur.length && pendingSpace) ? spaceWidth : 0;
            if (curW + gap + w > maxW && cur.length) {
                pushCur();
                cur.push({ ...atom, w });
                curW = w;
            } else {
                if (gap) { cur.push({ kind:'space', w:spaceWidth }); curW += spaceWidth; }
                cur.push({ ...atom, w });
                curW += w;
            }
            pendingSpace = false;
        }
        pushCur();
    }
    return outLines;
}

function hexToRgba(hex, a) {
    const r=parseInt(hex.slice(1,3),16), g=parseInt(hex.slice(3,5),16), b=parseInt(hex.slice(5,7),16);
    return `rgba(${r},${g},${b},${a})`;
}

// ── Drag + Paint ──────────────────────────────────────────────────────────────
function initEditorDrag() {
    const canvas = document.getElementById('editor-canvas');
    if (!canvas) return;
    let drag = null;

    function pos(e) {
        const t = e.touches?.[0]||e, r = canvas.getBoundingClientRect();
        return {
            x: (t.clientX-r.left)/r.width*100,
            y: (t.clientY-r.top)/r.height*100,
            px: (t.clientX-r.left)/r.width * (editor.baseImage?.naturalWidth||480),
            py: (t.clientY-r.top)/r.height * (editor.baseImage?.naturalHeight||680),
        };
    }

    function paintAt(p, isStart) {
        const L = editor.layers[editor.activeLayer];
        if (!L || L.type !== 'paint' || L.locked) return;
        const ctx = L.canvas.getContext('2d');
        const size    = parseFloat(document.getElementById('ed-brush-size')?.value || 12);
        const opacity = parseFloat(document.getElementById('ed-brush-opacity')?.value || 1);
        const color   = document.getElementById('ed-brush-color')?.value || '#ff0000';

        ctx.globalCompositeOperation = editor.tool === 'erase' ? 'destination-out' : 'source-over';
        ctx.globalAlpha = opacity;
        ctx.strokeStyle = color;
        ctx.lineWidth   = size;
        ctx.lineCap     = 'round';
        ctx.lineJoin    = 'round';

        if (isStart || !editor.lastPaintPos) {
            ctx.beginPath();
            ctx.arc(p.px, p.py, size/2, 0, Math.PI*2);
            ctx.fillStyle = editor.tool === 'erase' ? 'rgba(0,0,0,1)' : color;
            ctx.fill();
        } else {
            ctx.beginPath();
            ctx.moveTo(editor.lastPaintPos.px, editor.lastPaintPos.py);
            ctx.lineTo(p.px, p.py);
            ctx.stroke();
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        editor.lastPaintPos = p;
    }

    // Comprueba si el puntero cae sobre uno de los 4 handles de la capa activa
    // (imagen o texto). Devuelve 'nw'|'ne'|'sw'|'se' o null.
    function handleAt(p) {
        const L = editor.layers[editor.activeLayer];
        if (!L) return null;
        const NW = editor.baseImage?.naturalWidth  || 480;
        const NH = editor.baseImage?.naturalHeight || 680;
        let ix, iy, iw, ih, px = p.px, py = p.py;
        if (L.type === 'image') {
            if (!L.imgEl?.complete) return null;
            ix = (L.x/100)*NW; iy = (L.y/100)*NH;
            iw = (L.w/100)*NW; ih = (L.h/100)*NH;
            const rot = (L.rotation||0) * Math.PI/180;
            if (rot) {
                // El punto del click está en espacio de canvas (rotado); lo "des-rotamos"
                // alrededor del centro de la capa para poder comparar contra las esquinas
                // sin rotar, igual que hace drawResizeHandles.
                const cx = ix+iw/2, cy = iy+ih/2;
                const relX = p.px-cx, relY = p.py-cy;
                const cos = Math.cos(-rot), sin = Math.sin(-rot);
                px = cx + (relX*cos - relY*sin);
                py = cy + (relX*sin + relY*cos);
            }
        } else if (L.type === 'text') {
            if (!L.text.trim() || L._boxPxW == null) return null; // aún no se ha dibujado ninguna caja para esta capa
            ix = (L.x/100)*NW - 4; iy = (L.y/100)*NH - 3;
            iw = L._boxPxW; ih = L._boxPxH;
        } else return null;
        const r = Math.max(6, NH*EDITOR_HANDLE_R_FRAC) * 1.6; // objetivo de click algo más generoso que el dibujo
        const corners = { nw:[ix,iy], ne:[ix+iw,iy], sw:[ix,iy+ih], se:[ix+iw,iy+ih] };
        for (const name of Object.keys(corners)) {
            const [hx,hy] = corners[name];
            if (Math.hypot(px-hx, py-hy) <= r) return name;
        }
        return null;
    }
    function cursorForHandle(h) { return (h==='nw'||h==='se') ? 'nwse-resize' : 'nesw-resize'; }

    // Devuelve el centro (px) y la rotación (rad) de la capa de imagen activa, o null.
    function imageLayerGeometry(L) {
        if (!L || L.type !== 'image' || !L.imgEl?.complete) return null;
        const NW = editor.baseImage?.naturalWidth  || 480;
        const NH = editor.baseImage?.naturalHeight || 680;
        const ix = (L.x/100)*NW, iy = (L.y/100)*NH;
        const iw = (L.w/100)*NW, ih = (L.h/100)*NH;
        return { cx: ix+iw/2, cy: iy+ih/2, iw, ih, rot: (L.rotation||0)*Math.PI/180, NW, NH };
    }

    // Comprueba si el puntero cae sobre el handle de rotación (punto verde sobre
    // el borde superior de la capa de imagen activa).
    function rotateHandleAt(p) {
        const L = editor.layers[editor.activeLayer];
        const g = imageLayerGeometry(L);
        if (!g) return false;
        const rh = Math.max(18, g.NH*0.03);
        const localX = 0, localY = -(g.ih/2+rh);
        const hx = g.cx + (localX*Math.cos(g.rot) - localY*Math.sin(g.rot));
        const hy = g.cy + (localX*Math.sin(g.rot) + localY*Math.cos(g.rot));
        const r = Math.max(6, g.NH*EDITOR_HANDLE_R_FRAC) * 1.6;
        return Math.hypot(p.px-hx, p.py-hy) <= r;
    }

    function onDown(e) {
        const p = pos(e);

        if (editor.tool === 'paint' || editor.tool === 'erase') {
            // Un solo snapshot para todo el trazo — cubre tanto la posible
            // creación/activación de la capa de pintura como el dibujo en sí.
            editorPushHistory();
            ensureActivePaintLayer();
            editor.painting = true;
            editor.lastPaintPos = null;
            paintAt(p, true);
            editorDraw();
            e.preventDefault(); return;
        }

        // Capa bloqueada u oculta: no se puede mover/redimensionar/rotar desde el lienzo
        // (sí se puede seguir editando texto/color desde el panel lateral).
        const activeL = editor.layers[editor.activeLayer];
        if (activeL?.locked || activeL?.hidden) return;

        // Rotar: click en el punto verde sobre el borde superior de una capa de imagen
        if (rotateHandleAt(p)) {
            editorPushHistory();
            const L = editor.layers[editor.activeLayer];
            const g = imageLayerGeometry(L);
            const startAngle = Math.atan2(p.py-g.cy, p.px-g.cx) * 180/Math.PI;
            drag = { mode:'rotate', i:editor.activeLayer, cx:g.cx, cy:g.cy, startAngle, startRot:(L.rotation||0) };
            e.preventDefault(); return;
        }

        // Resize: si la capa activa (imagen o texto) tiene un click en uno de sus handles
        const handle = handleAt(p);
        if (handle) {
            editorPushHistory();
            const L = editor.layers[editor.activeLayer];
            const NW = editor.baseImage?.naturalWidth  || 480;
            const NH = editor.baseImage?.naturalHeight || 680;
            let ow, oh;
            if (L.type === 'image') { ow = L.w; oh = L.h; }
            else { // texto: partir del tamaño de caja actual (manual si ya se fijó, si no el auto-calculado cacheado)
                ow = L.boxW != null ? L.boxW : (L._boxPxW/NW*100);
                oh = L.boxH != null ? L.boxH : (L._boxPxH/NH*100);
            }
            // sxpx/sypx/rot solo se usan si la capa es una imagen rotada, para corregir
            // el delta del arrastre a los ejes locales de la capa (ver onMove).
            // Si la capa de imagen tiene el aspecto bloqueado (icono 🔗), el
            // redimensionado con handles se comporta como si Shift estuviera
            // pulsado, sin necesidad de mantenerlo — comparte la misma lógica.
            const lockAspect = e.shiftKey || (L.type === 'image' && L.aspectLocked);
            drag = { mode:'resize', i:editor.activeLayer, handle, sx:p.x, sy:p.y, sxpx:p.px, sypx:p.py,
                      rot:(L.type==='image' ? (L.rotation||0)*Math.PI/180 : 0),
                      ox:L.x, oy:L.y, ow, oh, shift:lockAspect };
            e.preventDefault(); return;
        }

        // Modo move: solo se arrastra la capa activa (la del tab seleccionado),
        // nunca se cambia de capa por click, aunque otra esté más cerca del cursor.
        const L = editor.layers[editor.activeLayer];
        const isMovable = L && (L.type === 'text' ? L.text.trim() : L.imgEl?.complete);
        if (!isMovable) return;

        editorPushHistory();
        drag = { mode:'move', i:editor.activeLayer, sx:p.x, sy:p.y, ox:L.x, oy:L.y };
        e.preventDefault();
    }

    function onMove(e) {
        const p = pos(e);

        if (editor.painting && (editor.tool === 'paint' || editor.tool === 'erase')) {
            paintAt(p, false);
            editorDraw();
            e.preventDefault(); return;
        }

        if (!drag) {
            // Feedback de cursor al pasar por encima de un handle, sin arrastrar todavía
            const activeLm = editor.layers[editor.activeLayer];
            if (editor.tool === 'move' && !activeLm?.locked && !activeLm?.hidden) {
                const h = handleAt(p);
                canvas.style.cursor = h ? cursorForHandle(h) : (rotateHandleAt(p) ? 'grab' : 'default');
            } else if (editor.tool === 'move') {
                canvas.style.cursor = 'not-allowed';
            }
            return;
        }

        if (drag.mode === 'rotate') {
            const L = editor.layers[drag.i];
            const angleNow = Math.atan2(p.py-drag.cy, p.px-drag.cx) * 180/Math.PI;
            let newRot = drag.startRot + (angleNow-drag.startAngle);
            if (e.shiftKey) newRot = Math.round(newRot/15)*15; // Shift: encaja cada 15°
            L.rotation = ((newRot%360)+360)%360;
            const gr = document.getElementById('ed-irot');
            if (gr) { gr.value = Math.round(L.rotation); document.getElementById('ed-irot-val').textContent = Math.round(L.rotation)+'°'; }
            editorDraw(); e.preventDefault(); return;
        }

        if (drag.mode === 'resize') {
            const L = editor.layers[drag.i];
            const NWc = editor.baseImage?.naturalWidth  || 480;
            const NHc = editor.baseImage?.naturalHeight || 680;
            let dx, dy;
            if (drag.rot) {
                // La imagen está rotada: convertimos el delta del arrastre (en px
                // absolutos de canvas) a los ejes locales de la capa (des-rotando por
                // -rot) antes de aplicarlo a nw/nh, para que arrastrar la esquina se
                // sienta natural siguiendo la orientación de la imagen, no la del canvas.
                const dxPx = p.px-drag.sxpx, dyPx = p.py-drag.sypx;
                const cos = Math.cos(-drag.rot), sin = Math.sin(-drag.rot);
                const ldx = dxPx*cos - dyPx*sin, ldy = dxPx*sin + dyPx*cos;
                dx = ldx/NWc*100; dy = ldy/NHc*100;
            } else {
                dx = p.x-drag.sx; dy = p.y-drag.sy;
            }
            const MIN = 4; // % mínimo de ancho/alto para no invertir la capa
            let nx = drag.ox, ny = drag.oy, nw = drag.ow, nh = drag.oh;
            if (drag.handle === 'se') { nw = drag.ow+dx; nh = drag.oh+dy; }
            else if (drag.handle === 'nw') { nx = drag.ox+dx; ny = drag.oy+dy; nw = drag.ow-dx; nh = drag.oh-dy; }
            else if (drag.handle === 'ne') { ny = drag.oy+dy; nw = drag.ow+dx; nh = drag.oh-dy; }
            else if (drag.handle === 'sw') { nx = drag.ox+dx; nw = drag.ow-dx; nh = drag.oh+dy; }

            if (drag.shift) { // Shift: bloquear proporción original
                const ratio = drag.ow/drag.oh;
                if (Math.abs(nw-drag.ow) > Math.abs(nh-drag.oh)) nh = nw/ratio; else nw = nh*ratio;
                if (drag.handle === 'nw') { nx = drag.ox+(drag.ow-nw); ny = drag.oy+(drag.oh-nh); }
                else if (drag.handle === 'ne') { ny = drag.oy+(drag.oh-nh); }
                else if (drag.handle === 'sw') { nx = drag.ox+(drag.ow-nw); }
                editor._snapGuides = null; // el snapping podría romper la proporción bloqueada, se desactiva mientras Shift esté activo
            } else if (!e.altKey) { // Alt desactiva el snapping temporalmente, para ajustes finos
                ({ nx, ny, nw, nh } = editorApplySnapResize(drag.handle, nx, ny, nw, nh, NWc, NHc));
            } else {
                editor._snapGuides = null;
            }

            nw = Math.max(MIN, nw);
            nh = Math.max(MIN, nh);
            nx = Math.max(0, Math.min(100-nw, nx));
            ny = Math.max(0, Math.min(100-nh, ny));
            L.x = nx; L.y = ny;

            if (L.type === 'image') {
                L.w = nw; L.h = nh;
                const gw=document.getElementById('ed-iw'), gh=document.getElementById('ed-ih');
                const gx=document.getElementById('ed-ix'), gy=document.getElementById('ed-iy');
                if (gx) { gx.value=L.x.toFixed(1); document.getElementById('ed-ix-val').textContent=L.x.toFixed(1)+'%'; }
                if (gy) { gy.value=L.y.toFixed(1); document.getElementById('ed-iy-val').textContent=L.y.toFixed(1)+'%'; }
                if (gw) { gw.value=L.w.toFixed(0); document.getElementById('ed-iw-val').textContent=L.w.toFixed(0)+'%'; }
                if (gh) { gh.value=L.h.toFixed(0); document.getElementById('ed-ih-val').textContent=L.h.toFixed(0)+'%'; }
            } else if (L.type === 'text') {
                L.boxW = nw; L.boxH = nh; // fija el tamaño manual de la caja (deja de ser automático)
                const gx=document.getElementById('ed-x'), gy=document.getElementById('ed-y');
                if (gx) { gx.value=L.x.toFixed(1); document.getElementById('ed-x-val').textContent=L.x.toFixed(1)+'%'; }
                if (gy) { gy.value=L.y.toFixed(1); document.getElementById('ed-y-val').textContent=L.y.toFixed(1)+'%'; }
            }
            editorDraw(); e.preventDefault(); return;
        }

        // drag.mode === 'move'
        const L = editor.layers[drag.i];
        L.x = Math.max(0, Math.min(100, drag.ox+(p.x-drag.sx)));
        L.y = Math.max(0, Math.min(100, drag.oy+(p.y-drag.sy)));
        if (!e.altKey) { // Alt desactiva el snapping temporalmente, para ajustes finos
            const NWm = editor.baseImage?.naturalWidth  || 480;
            const NHm = editor.baseImage?.naturalHeight || 680;
            editorApplySnapMove(L, NWm, NHm);
        } else {
            editor._snapGuides = null;
        }

        if (L.type === 'text') {
            const gx = document.getElementById('ed-x');
            const gy = document.getElementById('ed-y');
            if (gx) { gx.value = L.x.toFixed(1); document.getElementById('ed-x-val').textContent = L.x.toFixed(1)+'%'; }
            if (gy) { gy.value = L.y.toFixed(1); document.getElementById('ed-y-val').textContent = L.y.toFixed(1)+'%'; }
        } else if (L.type === 'image') {
            const gx = document.getElementById('ed-ix');
            const gy = document.getElementById('ed-iy');
            if (gx) { gx.value = L.x.toFixed(1); document.getElementById('ed-ix-val').textContent = L.x.toFixed(1)+'%'; }
            if (gy) { gy.value = L.y.toFixed(1); document.getElementById('ed-iy-val').textContent = L.y.toFixed(1)+'%'; }
        }
        editorDraw(); e.preventDefault();
    }

    function onUp() {
        drag = null; editor.painting = false; editor.lastPaintPos = null; canvas.style.cursor = 'default';
        if (editor._snapGuides) { editor._snapGuides = null; editorDraw(); }
    }

    canvas.addEventListener('mousedown',  onDown);
    canvas.addEventListener('mousemove',  onMove);
    canvas.addEventListener('mouseup',    onUp);
    canvas.addEventListener('mouseleave', onUp);
    canvas.addEventListener('touchstart', onDown, {passive:false});
    canvas.addEventListener('touchmove',  onMove, {passive:false});
    canvas.addEventListener('touchend',   onUp);
}

// ── Reset ─────────────────────────────────────────────────────────────────────
function editorReset() {
    const card = state.cards[editor.cardIndex]; if (!card) return;
    delete card._editorLayers; delete card._hasEdits; delete card._paintCanvas;
    editor.layers = [
        Object.assign(makeLayer('Name',   '', 7, 8),  {bold:true,  size:28}),
        Object.assign(makeLayer('Type',   '',            7, 57), {size:22}),
        Object.assign(makeLayer('Rules',  '',            7, 63), {size:20, maxW:86}),
        Object.assign(makeLayer('Flavor', '',            7, 85), {size:18, maxW:86, italic:true, color:'#333'}),
        Object.assign(makeLayer('P/T',    '',           77, 94), {bold:true, size:24}),
    ];
    editor.activeLayer = 0;
    buildTabs(); syncControlsFromLayer(); editorDraw();
}

// ── Save ──────────────────────────────────────────────────────────────────────
function editorSave() {
    const previewCanvas = document.getElementById('editor-canvas');
    const card = state.cards[editor.cardIndex];
    if (!previewCanvas || !card) return;

    // Serializar capas (las de imagen guardan _imgSrc base64; las de pintura
    // conservan su canvas tal cual, ya no depende del campo antiguo)
    card._editorLayers = editor.layers.map(L => {
        if (L.type === 'image') {
            const { imgEl, ...rest } = L;
            return rest; // _imgSrc ya está guardado
        }
        return { ...L };
    });
    card._hasEdits  = editor.layers.some(L => L.type === 'image' || L.type === 'paint' || (L.type === 'text' && L.text.trim()));
    delete card._paintCanvas; // campo antiguo, migrado a capas 'paint' en card._editorLayers

    if (!card._originalImageUrl) {
        card._originalImageUrl = card._originalPdfUrl || card.pdfImageUrl || card.imageUrlHQ || card.imageUrl;
    }

    const exportCanvas = document.createElement('canvas');
    exportCanvas.width  = previewCanvas.width;
    exportCanvas.height = previewCanvas.height;
    drawLayers(exportCanvas, false);

    try {
        exportCanvas.toBlob(blob => {
            if (!blob) { setLog('Error exportando carta.', 'error'); return; }
            // Capturamos las blob: URLs que esta carta va a dejar de usar (de un
            // guardado anterior del editor, o de una subida custom) para poder
            // liberarlas después de reasignar — solo si ninguna otra carta
            // (p.ej. un duplicado) sigue apuntando a ellas.
            const staleUrls = typeof collectCardObjectUrls === 'function' ? collectCardObjectUrls(card) : null;
            const url = URL.createObjectURL(blob);
            if (!card._originalPdfUrl) card._originalPdfUrl = card.pdfImageUrl || card.imageUrlHQ || card.imageUrl;
            Object.assign(card, {
                imageUrl: url, imageUrlHQ: url, pdfImageUrl: url,
                imageUrl2: null, imageUrl2HQ: null, pdfImageUrl2: null,
                face2Name: null, _blob: blob, hqLoaded: true
            });
            if (staleUrls) revokeOrphanedObjectUrls(staleUrls);
            renderPreview();
            setLog(`✓ "${card.name}" guardada.`, 'ok');
            setTimeout(() => setLog('', ''), 3000);
            editor._dirty = false; // ya guardado: no preguntar por cambios sin guardar al cerrar
            closeCardEditor();
        }, 'image/png', 1.0);
    } catch(e) {
        if (e.name === 'SecurityError') {
            setLog('⚠ En local no se puede exportar. Sube a GitHub Pages o usa localhost.', 'error');
        } else {
            setLog('Error: ' + e.message, 'error');
        }
    }
}

// ── Init ──────────────────────────────────────────────────────────────────────
function initCardEditor() {
    // Atajos de teclado: solo mientras el modal del editor está abierto, y sin
    // interferir si el usuario está escribiendo en un textarea/input de texto
    // (para no pisar Ctrl+Z del propio campo de texto nativo del navegador).
    document.addEventListener('keydown', e => {
        if (!document.getElementById('editor-modal')?.classList.contains('open')) return;
        const tag = document.activeElement?.tagName;
        if ((tag === 'TEXTAREA' || tag === 'INPUT') && !(e.ctrlKey || e.metaKey)) return;
        const isTextField = tag === 'TEXTAREA' || (tag === 'INPUT' && document.activeElement.type === 'text');
        if (isTextField) return; // deja que el undo nativo del campo de texto funcione
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            if (e.shiftKey) editorRedo(); else editorUndo();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
            e.preventDefault();
            editorRedo();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
            e.preventDefault();
            editorDuplicateLayer();
        }
    });

    document.getElementById('editor-canvas-scroll')?.addEventListener('wheel', e => {
        if (!e.ctrlKey && !e.metaKey) return; // sin Ctrl/Cmd, la rueda hace scroll normal (paneo)
        e.preventDefault();
        editorZoomBy(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY);
    }, { passive: false });

    // Paneo con el botón central del ratón (no interfiere con el arrastre de
    // capas, que usa el botón izquierdo).
    (() => {
        const scrollEl = document.getElementById('editor-canvas-scroll');
        if (!scrollEl) return;
        let panning = false, startX = 0, startY = 0, startLeft = 0, startTop = 0;
        scrollEl.addEventListener('mousedown', e => {
            if (e.button !== 1) return;
            e.preventDefault();
            panning = true;
            startX = e.clientX; startY = e.clientY;
            startLeft = scrollEl.scrollLeft; startTop = scrollEl.scrollTop;
            scrollEl.style.cursor = 'grabbing';
        });
        window.addEventListener('mousemove', e => {
            if (!panning) return;
            scrollEl.scrollLeft = startLeft - (e.clientX-startX);
            scrollEl.scrollTop  = startTop  - (e.clientY-startY);
        });
        window.addEventListener('mouseup', () => { panning = false; scrollEl.style.cursor = ''; });
    })();

    // Controles de texto
    ['ed-text','ed-font','ed-size','ed-bold','ed-italic'].forEach(id =>
        document.getElementById(id)?.addEventListener('input', syncLayerFromControls)
    );
    document.getElementById('ed-color')?.addEventListener('input', e => {
        document.getElementById('ed-color-hex').value = e.target.value;
        syncLayerFromControls();
    });
    document.getElementById('ed-color-hex')?.addEventListener('input', e => {
        if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
            document.getElementById('ed-color').value = e.target.value;
            syncLayerFromControls();
        }
    });
    document.getElementById('ed-bg-toggle')?.addEventListener('input', syncLayerFromControls);
    document.getElementById('ed-bg-color')?.addEventListener('input', e => {
        document.getElementById('ed-bg-hex').value = e.target.value;
        syncLayerFromControls();
    });
    document.getElementById('ed-bg-hex')?.addEventListener('input', e => {
        if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
            document.getElementById('ed-bg-color').value = e.target.value;
            syncLayerFromControls();
        }
    });
    document.getElementById('ed-bg-opacity')?.addEventListener('input', e => {
        const v = document.getElementById('ed-bg-opacity-val');
        if (v) v.textContent = Math.round(e.target.value*100)+'%';
        syncLayerFromControls();
    });
    ['ed-x','ed-y','ed-w'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', e => {
            const v = document.getElementById(id+'-val');
            if (v) v.textContent = parseFloat(e.target.value).toFixed(1)+'%';
            syncLayerFromControls();
        });
    });

    // Controles de imagen: posición (sin bloqueo de aspecto)
    ['ed-ix','ed-iy'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', e => {
            const v = document.getElementById(id+'-val');
            if (v) v.textContent = parseFloat(e.target.value).toFixed(1)+'%';
            syncLayerFromControls();
        });
    });
    // Ancho / Alto: si L.aspectLocked está activo, mover uno recalcula el otro
    // manteniendo el ratio guardado en L._aspectRatio (ver editorToggleAspectLock).
    document.getElementById('ed-iw')?.addEventListener('input', e => {
        const v = document.getElementById('ed-iw-val');
        if (v) v.textContent = parseFloat(e.target.value).toFixed(1)+'%';
        const L = editor.layers[editor.activeLayer];
        if (L && L.type === 'image' && L.aspectLocked && L._aspectRatio) {
            const newH = Math.max(1, Math.min(100, parseFloat(e.target.value) / L._aspectRatio));
            const ihEl = document.getElementById('ed-ih'), ihVal = document.getElementById('ed-ih-val');
            if (ihEl) ihEl.value = newH;
            if (ihVal) ihVal.textContent = newH.toFixed(1)+'%';
        }
        syncLayerFromControls();
    });
    document.getElementById('ed-ih')?.addEventListener('input', e => {
        const v = document.getElementById('ed-ih-val');
        if (v) v.textContent = parseFloat(e.target.value).toFixed(1)+'%';
        const L = editor.layers[editor.activeLayer];
        if (L && L.type === 'image' && L.aspectLocked && L._aspectRatio) {
            const newW = Math.max(1, Math.min(100, parseFloat(e.target.value) * L._aspectRatio));
            const iwEl = document.getElementById('ed-iw'), iwVal = document.getElementById('ed-iw-val');
            if (iwEl) iwEl.value = newW;
            if (iwVal) iwVal.textContent = newW.toFixed(1)+'%';
        }
        syncLayerFromControls();
    });
    document.getElementById('ed-io')?.addEventListener('input', e => {
        const v = document.getElementById('ed-io-val');
        if (v) v.textContent = Math.round(e.target.value*100)+'%';
        syncLayerFromControls();
    });
    document.getElementById('ed-irot')?.addEventListener('input', e => {
        const v = document.getElementById('ed-irot-val');
        if (v) v.textContent = Math.round(e.target.value)+'°';
        syncLayerFromControls();
    });

    // Controles de pincel
    document.getElementById('ed-brush-size')?.addEventListener('input', e => {
        const v = document.getElementById('ed-brush-size-val');
        if (v) v.textContent = e.target.value;
    });
    document.getElementById('ed-brush-opacity')?.addEventListener('input', e => {
        const v = document.getElementById('ed-brush-opacity-val');
        if (v) v.textContent = Math.round(e.target.value*100)+'%';
    });

    // Upload de imagen en el panel de capa de imagen
    document.getElementById('ed-img-file')?.addEventListener('change', e => {
        const L = editor.layers[editor.activeLayer];
        if (!L || L.type !== 'image') return;
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = ev => {
            const img = new Image();
            img.onload = () => { editorPushHistory(); L.imgEl = img; L._imgSrc = ev.target.result; editorDraw(); };
            img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
    });

    initEditorDrag();

    document.getElementById('editor-modal')
        ?.addEventListener('click', e => { if (e.target===e.currentTarget) closeCardEditor(); });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCardEditor);
} else {
    initCardEditor();
}
