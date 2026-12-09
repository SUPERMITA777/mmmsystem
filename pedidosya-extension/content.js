// content.js - Inyectado en portal-app.pedidosya.com / partner.pedidosya.com
console.log("🍕 MMM SYSTEM LINKER: Monitor de PedidosYa v2.13 Iniciado");

// Inyectar el script interceptor en el DOM de la página
function injectScript(file) {
    try {
        const s = document.createElement('script');
        s.setAttribute('type', 'text/javascript');
        s.setAttribute('src', chrome.runtime.getURL(file));
        (document.head || document.documentElement).appendChild(s);
        s.onload = () => s.remove();
    } catch (e) {
        console.error("Error inyectando script:", e);
    }
}

injectScript('injected.js');

// Evitar procesar el mismo pedido en el mismo estado sin datos nuevos
let ultimosEstados = new Map(); // id_py -> { estadoMmm, numeroReal, clienteDireccion }
let debugLogShown = new Set(); // id_py -> true

// Mapeo automático de estados de PedidosYa hacia MMM SYSTEM
function mapearEstadoPedidosYa(rawStatus) {
    if (!rawStatus) return "preparando";
    const s = rawStatus.toUpperCase().trim();

    // 1. Entregado / Finalizado / Despachado / Cancelado / Baja
    if (s.includes("DELIVERED") || 
        s.includes("PICKED_UP") || 
        s.includes("IN_DELIVERY") || 
        s.includes("RECONCILED") || 
        s.includes("RECONCILIATION") ||
        s.includes("CANCELLED") ||
        s.includes("CANCELED") ||
        s.includes("REJECTED")) {
        return "entregado";
    }

    // 2. Listo (Comida lista para retirar / rider asignado o esperando)
    if (s.includes("READY") || 
        s.includes("WAITING_FOR_TRANSPORT") || 
        s.includes("WAITING_FOR_COURIER") || 
        s.includes("COURIER_ARRIVED") ||
        s.includes("DRIVER_ARRIVED") ||
        s.includes("NEAR_STORE")) {
        return "listo";
    }

    // 3. Todo pedido entrante / recibido / aceptado / impreso en PedidosYa: EN PREPARACIÓN
    // PedidosYa no utiliza confirmación manual en MMM: al entrar e imprimirse se cocina directamente
    return "preparando";
}

// Escuchar mensajes provenientes de injected.js
window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;

    if (event.data.source === "MMM_PY_INTERCEPTOR") {
        const { tipo, url, data } = event.data.payload || {};
        if (!data) return;

        if (tipo === "CATALOGO_PY") {
            procesarCatalogo(data, url);
        } else {
            procesarDatosDeRed(data, url);
        }
    } else if (event.data.source === "MMM_PY_ACTION_RESULT") {
        const { actionId, success, error } = event.data;
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
            chrome.runtime.sendMessage({
                action: "UPDATE_PEDIDOSYA_ACTION",
                payload: { actionId, success, error }
            });
        }
    } else if (event.data.source === "MMM_PY_HTTP_REQUEST") {
        const { requestId, payload } = event.data;
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
            chrome.runtime.sendMessage({
                action: "EXECUTE_PY_HTTP",
                payload: payload
            }, (res) => {
                const response = res || { ok: false, error: chrome.runtime?.lastError?.message || "Error en background" };
                window.postMessage({
                    source: "MMM_PY_HTTP_RESPONSE",
                    requestId: requestId,
                    response: response
                }, "*");
            });
        } else {
            window.postMessage({
                source: "MMM_PY_HTTP_RESPONSE",
                requestId: requestId,
                response: { ok: false, error: "Extensión no disponible en content.js" }
            }, "*");
        }
    }
});

// Polling de acciones pendientes desde MMM SYSTEM hacia PedidosYa (cada 12 segundos)
setInterval(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;

    chrome.runtime.sendMessage({ action: "POLL_PEDIDOSYA_ACTIONS" }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.success && Array.isArray(res.acciones) && res.acciones.length > 0) {
            console.log(`⚡ [MMM System Linker] Se recibieron ${res.acciones.length} acciones para ejecutar en PedidosYa:`, res.acciones);
            res.acciones.forEach(action => {
                window.postMessage({
                    source: "MMM_PY_EXECUTE_ACTION",
                    action: action
                }, "*");
            });
        }
    });
}, 12000);

function parseNumeroPrecio(val) {
    if (val === null || val === undefined) return 0;
    if (typeof val === 'number') return val;
    if (typeof val === 'string') {
        const clean = val.replace(/[^0-9.,]/g, '').trim();
        if (!clean) return 0;
        if (clean.includes(',') && clean.includes('.')) {
            return parseFloat(clean.replace(/\./g, '').replace(',', '.'));
        }
        if (clean.includes(',')) {
            return parseFloat(clean.replace(',', '.'));
        }
        return parseFloat(clean);
    }
    return 0;
}

function extraerPrecioProducto(p) {
    if (!p || typeof p !== 'object') return 0;

    // 1. Directo en p.price o p.pricing
    let precio = parseNumeroPrecio(p.price) || 
                 parseNumeroPrecio(p.pricing?.price) || 
                 parseNumeroPrecio(p.pricing?.amount) || 
                 parseNumeroPrecio(p.vendorPrice) || 
                 parseNumeroPrecio(p.salePrice) || 
                 parseNumeroPrecio(p.basePrice) || 
                 parseNumeroPrecio(p.unitPrice) || 
                 parseNumeroPrecio(p.amount) || 
                 parseNumeroPrecio(p.finalPrice);
    if (precio > 0) return precio;

    // 2. En vendorOverrides (Delivery Hero / PedidosYa v5)
    if (p.vendorOverrides && typeof p.vendorOverrides === 'object') {
        const vo = p.vendorOverrides;
        precio = parseNumeroPrecio(vo.price) || 
                 parseNumeroPrecio(vo.pricing?.price) || 
                 parseNumeroPrecio(vo.pricing?.amount) || 
                 parseNumeroPrecio(vo.vendorPrice) || 
                 parseNumeroPrecio(vo.basePrice);
        if (precio > 0) return precio;
    }

    // 3. En sizes (Delivery Hero con sizeSupport=true)
    if (Array.isArray(p.sizes) && p.sizes.length > 0) {
        for (const s of p.sizes) {
            precio = parseNumeroPrecio(s.price) || 
                     parseNumeroPrecio(s.vendorPrice) || 
                     parseNumeroPrecio(s.pricing?.price) || 
                     parseNumeroPrecio(s.pricing?.amount) || 
                     parseNumeroPrecio(s.vendorOverrides?.price);
            if (precio > 0) return precio;
        }
    }

    // 4. En variants
    if (Array.isArray(p.variants) && p.variants.length > 0) {
        for (const v of p.variants) {
            precio = parseNumeroPrecio(v.price) || 
                     parseNumeroPrecio(v.pricing?.price) || 
                     parseNumeroPrecio(v.pricing?.amount);
            if (precio > 0) return precio;
        }
    }

    return 0;
}

// Desempaquetador universal recursivo de productos de catálogo
function aplanarProductos(data) {
    const list = [];
    const seen = new Set();
    if (!data) return list;

    function walk(node) {
        if (!node || typeof node !== 'object') return;

        if (Array.isArray(node)) {
            for (const item of node) walk(item);
            return;
        }

        // Explorar posibles contenedores de catálogo
        if (Array.isArray(node.products)) walk(node.products);
        if (Array.isArray(node.items)) walk(node.items);
        if (Array.isArray(node.categories)) walk(node.categories);
        if (Array.isArray(node.sections)) walk(node.sections);
        if (Array.isArray(node.catalogProducts)) walk(node.catalogProducts);
        if (Array.isArray(node.elements)) walk(node.elements);
        if (Array.isArray(node.data)) walk(node.data);

        const id = node.id || node.productId || node.catalogProductId || node.code;
        const name = node.name || node.title || node.productName;

        if (name && typeof name === 'string' && id) {
            const sId = String(id).trim();
            if (!seen.has(sId)) {
                seen.add(sId);
                list.push(node);
            }
        }
    }

    walk(data);
    return list;
}

// Extraer lista de productos desde los diferentes formatos de catálogo de PedidosYa
function extraerProductosCatalogo(data) {
    const prods = aplanarProductos(data);
    const resultado = [];
    const vistos = new Set();

    prods.forEach(p => {
        if (!p || typeof p !== 'object') return;
        const nombre = p.name || p.title || p.productName;
        if (!nombre || typeof nombre !== 'string') return;

        const cleanNombre = nombre.trim();
        const norm = cleanNombre.toLowerCase();
        if (vistos.has(norm)) return;
        vistos.add(norm);

        const precio = extraerPrecioProducto(p);
        const descripcion = p.description || p.desc || "";
        const imagenUrl = p.imageUrl || p.image || p.picture || (Array.isArray(p.images) && p.images[0]?.url) || "";
        const idPy = p.id || p.productId || p.catalogProductId || p.code || "";

        resultado.push({
            id_py: String(idPy),
            nombre: cleanNombre,
            descripcion: descripcion.trim(),
            precio: precio || 0,
            imagen_url: imagenUrl
        });
    });

    return resultado;
}

function procesarCatalogo(data, url) {
    try {
        const productos = extraerProductosCatalogo(data);
        if (!productos || productos.length === 0) return;

        console.log(`📋 [MMM System Linker] Catálogo detectado (${productos.length} productos).`);

        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
            chrome.runtime.sendMessage({
                action: "PEDIDOSYA_CATALOG_DETECTED",
                payload: { productos }
            });
        }
    } catch (e) {
        console.error("Error procesando catálogo:", e);
    }
}

// Validación estricta: sólo pedidos reales de clientes, NUNCA productos del catálogo
function esPedidoValido(obj) {
    if (!obj || typeof obj !== 'object') return false;

    // Si tiene campos de catálogo/producto de menú, descartar inmediatamente
    if (obj.categoryId || obj.modifierGroupIds || obj.barcode || obj.sectionId || obj.platformCatalogId) {
        return false;
    }

    // Debe tener un identificador
    const id = obj.id || obj.orderId || obj.deliveryId;
    if (!id) return false;

    // Debe tener estado de pedido, datos de cliente, items, o total válido
    const hasStatus = !!(obj.status || obj.deliveryStatus || obj.state);
    const hasCustomer = !!(obj.customer || obj.customerName || obj.user);
    const hasItems = Array.isArray(obj.items || obj.products || obj.orderItems) && (obj.items?.length > 0 || obj.products?.length > 0);
    const total = parseFloat(obj.total || obj.totalAmount || obj.pricing?.total || obj.payment?.total || 0);

    // Si no tiene status ni cliente ni items y el total es 0, no es un pedido de cliente
    if (!hasStatus && !hasCustomer && (!hasItems || total === 0)) {
        return false;
    }

    return true;
}

function procesarDatosDeRed(data, url) {
    const candidatos = [];
    const seen = new Set();

    function recolectar(node, depth) {
        if (!node || typeof node !== 'object' || depth > 3) return;
        if (Array.isArray(node)) {
            node.forEach(item => {
                if (esPedidoValido(item)) {
                    const oid = String(item.id || item.orderId || item.deliveryId);
                    if (!seen.has(oid)) {
                        seen.add(oid);
                        candidatos.push(item);
                    }
                } else {
                    recolectar(item, depth + 1);
                }
            });
            return;
        }

        if (esPedidoValido(node)) {
            const oid = String(node.id || node.orderId || node.deliveryId);
            if (!seen.has(oid)) {
                seen.add(oid);
                candidatos.push(node);
            }
            return;
        }

        const wrappers = ['deliveries', 'orders', 'results', 'content', 'payload', 'data', 'order', 'delivery'];
        for (const key of wrappers) {
            if (node[key]) recolectar(node[key], depth + 1);
        }
    }

    recolectar(data, 0);

    candidatos.forEach(item => {
        normalizarYEnviarOrden(item);
    });
}

function esNumeroOrdenValido(val) {
    if (val === null || val === undefined) return null;
    const str = String(val).replace(/^#/, '').trim();
    if (!str || str.length > 20) return null;
    if (/^oma_/i.test(str)) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)) return null;
    return str;
}

function extraerNumeroReal(orden) {
    const fuentes = [orden, orden.order, orden.delivery, orden.details, orden.metadata, orden.platform, orden.pickup];
    const camposPrioritarios = [
        'shortCode', 'short_code',
        'orderNumber', 'order_number',
        'displayNumber', 'display_number',
        'displayId', 'display_id',
        'displayCode', 'display_code',
        'shortNumber', 'shortOrderNumber',
        'shortId', 'short_id',
        'orderCode', 'order_code',
        'ticketNumber', 'ticket_number', 'receiptNumber',
        'pickupCode', 'pickup_code', 'collectionCode',
        'pinCode', 'pin',
        'platformOrderCode', 'platformOrderNumber',
        'referenceCode', 'referenceId',
        'externalOrderId', 'externalId',
        'posId', 'code'
    ];

    for (const fuente of fuentes) {
        if (!fuente || typeof fuente !== 'object') continue;
        for (const campo of camposPrioritarios) {
            const valido = esNumeroOrdenValido(fuente[campo]);
            if (valido) return valido;
        }
    }
    return null;
}

function formatearDireccionObj(addr) {
    if (!addr) return "";
    if (typeof addr === 'string') return addr.trim();
    if (typeof addr !== 'object' || Array.isArray(addr)) return "";

    const directFull = addr.fullAddress || addr.formattedAddress || addr.formatted || addr.completeAddress || addr.displayAddress || addr.addressLine || addr.text || addr.label;
    const street = addr.street || addr.streetName || addr.road || addr.route || addr.line1 || addr.addressLine1 || addr.address1 || addr.streetAddress || addr.thoroughfare || addr.name || "";
    const number = addr.streetNumber || addr.number || addr.houseNumber || addr.doorNumber || addr.buildingNumber || addr.exteriorNumber || addr.altura || addr.num || "";
    const floor = addr.floor || addr.piso || "";
    const apt = addr.apartment || addr.apt || addr.flat || addr.flatNumber || addr.unit || addr.depto || addr.department || "";
    const line2 = addr.line2 || addr.addressLine2 || addr.address2 || addr.complement || addr.building || addr.block || addr.entrance || "";
    const locality = addr.neighborhood || addr.district || addr.suburb || addr.locality || addr.city || "";
    const instructions = addr.deliveryInstructions || addr.instructions || addr.reference || addr.comments || addr.notes || "";

    let base = "";
    if (directFull && typeof directFull === 'string' && directFull.trim()) {
        base = directFull.trim();
    } else if (street && typeof street === 'string' && street.trim()) {
        base = street.trim();
        if (number && !base.toLowerCase().includes(String(number).trim().toLowerCase())) {
            base = `${base} ${String(number).trim()}`;
        }
    }

    if (!base) return "";

    const extras = [];
    if (floor && !base.toLowerCase().includes(String(floor).trim().toLowerCase())) {
        extras.push(`Piso ${String(floor).trim()}`);
    }
    if (apt && !base.toLowerCase().includes(String(apt).trim().toLowerCase())) {
        extras.push(`Depto ${String(apt).trim()}`);
    }
    if (line2 && typeof line2 === 'string' && line2.trim() && !base.toLowerCase().includes(line2.trim().toLowerCase())) {
        extras.push(line2.trim());
    }
    if (locality && typeof locality === 'string' && locality.trim() && !base.toLowerCase().includes(locality.trim().toLowerCase())) {
        extras.push(locality.trim());
    }
    if (instructions && typeof instructions === 'string' && instructions.trim() && !base.toLowerCase().includes(instructions.trim().toLowerCase())) {
        extras.push(`(${instructions.trim()})`);
    }

    return extras.length > 0 ? `${base}, ${extras.join(', ')}` : base;
}

function extraerDireccion(orden) {
    const candidatos = [
        orden.delivery?.address,
        orden.delivery?.dropoff?.address,
        orden.delivery?.destination?.address,
        orden.delivery?.deliveryAddress,
        orden.dropoff?.address,
        orden.dropoff?.location,
        orden.dropoff,
        orden.destination?.address,
        orden.destination,
        orden.deliveryAddress,
        orden.delivery_address,
        orden.shippingAddress,
        orden.shipping?.address,
        orden.customer?.address,
        orden.customer?.deliveryAddress,
        orden.customer?.shippingAddress,
        Array.isArray(orden.customer?.addresses) ? orden.customer.addresses[0] : null,
        orden.recipient?.address,
        orden.order?.delivery?.address,
        orden.order?.deliveryAddress,
        orden.order?.customer?.address,
        orden.order?.dropoff?.address,
        orden.address,
        orden.clientAddress,
        orden.customerAddress
    ];

    for (const cand of candidatos) {
        const formatted = formatearDireccionObj(cand);
        if (formatted) return formatted;
    }

    // Escaneo recursivo seguro (ignorando direcciones del local/pickup/vendor)
    const skipKeys = new Set(['pickup', 'vendor', 'restaurant', 'store', 'origin', 'merchant', 'branch', 'shop', 'items', 'products', 'payments']);
    function buscarRecursivo(node, depth) {
        if (!node || typeof node !== 'object' || depth > 4) return "";
        if (Array.isArray(node)) {
            for (const el of node) {
                const f = buscarRecursivo(el, depth + 1);
                if (f) return f;
            }
            return "";
        }
        const direct = formatearDireccionObj(node);
        if (direct && (node.street || node.streetName || node.formattedAddress || node.fullAddress || node.addressLine1 || node.line1)) {
            return direct;
        }
        for (const [k, v] of Object.entries(node)) {
            const kl = k.toLowerCase();
            if (skipKeys.has(kl)) continue;
            if ((kl.includes('address') || kl.includes('dropoff') || kl.includes('destination')) && v) {
                const f = formatearDireccionObj(v);
                if (f) return f;
            }
            if (v && typeof v === 'object') {
                const f = buscarRecursivo(v, depth + 1);
                if (f) return f;
            }
        }
        return "";
    }

    return buscarRecursivo(orden, 0);
}

function extraerCoordenadas(orden) {
    const nodos = [
        orden.delivery?.address,
        orden.delivery?.dropoff?.address,
        orden.delivery?.dropoff?.location,
        orden.dropoff?.address,
        orden.dropoff?.location,
        orden.dropoff,
        orden.destination?.address,
        orden.destination?.location,
        orden.destination,
        orden.deliveryAddress,
        orden.customer?.address
    ];

    for (const n of nodos) {
        if (!n || typeof n !== 'object') continue;
        const pts = [n, n.coordinates, n.location, n.geo, n.point];
        for (const p of pts) {
            if (!p || typeof p !== 'object') continue;
            const lat = parseFloat(p.lat ?? p.latitude);
            const lng = parseFloat(p.lng ?? p.lon ?? p.longitude);
            if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
                return { lat, lng };
            }
        }
    }
    return { lat: null, lng: null };
}

function normalizarYEnviarOrden(orden) {
    try {
        const idPy = orden.id || orden.orderId || orden.shortId || orden.deliveryId || orden.code;
        if (!idPy) return;

        const idStr = String(idPy);
        const rawStatus = (orden.status || orden.deliveryStatus || '').toUpperCase().trim();

        const estadoMmm = mapearEstadoPedidosYa(rawStatus);

        // Buscar el NÚMERO VISIBLE REAL de comanda (ej: #5245, 4521, etc.)
        const numeroReal = extraerNumeroReal(orden);

        // Datos del cliente
        let rawClienteNombre = "";
        if (orden.customer) {
            if (orden.customer.name) {
                rawClienteNombre = orden.customer.name;
            } else if (orden.customer.fullName || orden.customer.full_name) {
                rawClienteNombre = orden.customer.fullName || orden.customer.full_name;
            } else if (orden.customer.firstName || orden.customer.lastName || orden.customer.first_name || orden.customer.last_name) {
                rawClienteNombre = `${orden.customer.firstName || orden.customer.first_name || ''} ${orden.customer.lastName || orden.customer.last_name || ''}`.trim();
            }
        }
        if (!rawClienteNombre) {
            rawClienteNombre = orden.customerName || 
                               orden.clientName || 
                               orden.dropoff?.contactName ||
                               orden.recipient?.name || 
                               orden.delivery?.customer?.name || 
                               orden.delivery?.customerName ||
                               orden.user?.name || 
                               (orden.user?.firstName ? `${orden.user.firstName || ''} ${orden.user.lastName || ''}`.trim() : "") ||
                               "";
        }

        let clienteNombre = "";
        if (rawClienteNombre && rawClienteNombre.trim()) {
            const clean = rawClienteNombre.trim();
            clienteNombre = clean.toLowerCase().includes("(peya)") ? clean : `${clean} (peya)`;
        } else {
            clienteNombre = "Cliente (peya)";
        }

        const clienteTelefono = orden.customer?.phone || orden.customer?.phoneNumber || orden.customer?.mobile || orden.customerPhone || orden.dropoff?.phone || orden.recipient?.phone || "0000000000";
        const clienteDireccion = extraerDireccion(orden);
        const coords = extraerCoordenadas(orden);

        if ((!numeroReal || !clienteDireccion) && !debugLogShown.has(idStr)) {
            debugLogShown.add(idStr);
            console.log("🔍 [MMM System Linker] Diagnóstico orden PY:", {
                id: idStr,
                numeroRealEncontrado: numeroReal,
                direccionEncontrada: clienteDireccion,
                keys: Object.keys(orden),
                customer: orden.customer || null,
                delivery: orden.delivery || null,
                dropoff: orden.dropoff || null,
                destination: orden.destination || null,
                order: orden.order || null
            });
        }

        // Si ya procesamos esta orden con este mismo estado sin descubrir número real ni dirección nueva, omitir
        const prev = ultimosEstados.get(idStr);
        if (prev &&
            prev.estadoMmm === estadoMmm &&
            (!numeroReal || prev.numeroReal === numeroReal) &&
            (!clienteDireccion || prev.clienteDireccion === clienteDireccion)) {
            return;
        }

        // Totales
        const total = parseFloat(orden.total || orden.totalAmount || orden.pricing?.total || orden.payment?.total || 0);

        // Método de pago (discriminación robusta entre EFECTIVO y ONLINE TARJETA)
        let metodoPago = "ONLINE TARJETA";

        const candidatePaymentTexts = [
            orden.paymentMethod,
            orden.paymentType,
            orden.paymentMode,
            orden.payment?.method,
            orden.payment?.type,
            orden.payment?.name,
            orden.payment?.title,
            orden.payment?.description,
            orden.collectionType
        ];

        if (Array.isArray(orden.payments)) {
            orden.payments.forEach(p => {
                if (p) candidatePaymentTexts.push(p.method, p.type, p.name, p.description);
            });
        }

        const paymentAllText = candidatePaymentTexts.filter(Boolean).map(c => String(c).toLowerCase()).join(" ");

        const isCashOnDelivery = orden.cashOnDelivery === true || 
                                 orden.isPrepaid === false || 
                                 orden.prepaid === false || 
                                 orden.payment?.isPrepaid === false || 
                                 orden.payment?.prepaid === false ||
                                 orden.collectionType === "VENDOR" || 
                                 orden.collectionType === "RESTAURANT";

        const hasCashKeyword = paymentAllText.includes("cash") || 
                               paymentAllText.includes("efectivo") || 
                               paymentAllText.includes("cod");

        const rawAllNotes = `${orden.notes || ''} ${orden.comment || ''} ${orden.deliveryNotes || ''} ${orden.driverNotes || ''}`.toLowerCase();
        const hasCashInNotes = rawAllNotes.includes("abona con") || 
                               rawAllNotes.includes("paga con") || 
                               rawAllNotes.includes("pago en efectivo") || 
                               rawAllNotes.includes("vuelto de") || 
                               rawAllNotes.includes("cambio de");

        if (isCashOnDelivery || hasCashKeyword || hasCashInNotes) {
            metodoPago = "EFECTIVO (PEYA)";
        } else {
            metodoPago = "ONLINE TARJETA (PEYA)";
        }

        // Ítems / Productos
        const rawItems = orden.items || orden.products || orden.orderItems || [];
        const items = [];

        rawItems.forEach(item => {
            const nombre = item.name || item.productName || item.title || "Producto PedidosYa";
            const cantidad = parseInt(item.quantity || item.qty || 1);
            const precio = parseFloat(item.price || item.unitPrice || 0);
            
            // Adicionales / toppings / gustos
            const adicionales = [];
            const subitems = item.options || item.modifiers || item.subItems || item.toppings || [];
            subitems.forEach(sub => {
                const subNombre = sub.name || sub.title;
                if (subNombre) adicionales.push(subNombre);
            });

            const notasItem = item.notes || item.comment || "";

            items.push({
                nombre,
                cantidad,
                precio,
                adicionales,
                notas: notasItem
            });
        });

        // Notas del pedido completo
        const notas = orden.notes || orden.comment || orden.deliveryNotes || `ID PedidosYa: ${idStr}`;

        // Modalidad de venta (Delivery vs Take Away / Pickup)
        const typeStr = String(orden.type || orden.orderType || orden.deliveryType || orden.shippingType || orden.fulfillmentType || '').toUpperCase();
        const isPickup = orden.isPickup === true || 
                         orden.pickup === true || 
                         typeStr.includes("PICKUP") || 
                         typeStr.includes("TAKEAWAY") || 
                         typeStr.includes("TAKE_AWAY") || 
                         typeStr.includes("COLLECTION");
        const tipoPedido = isPickup ? "takeaway" : "delivery";

        const payload = {
            id_py: idStr,
            status_py: rawStatus,
            estado_mmm: estadoMmm,
            tipo: tipoPedido,
            numero_real: numeroReal ? String(numeroReal).replace(/^#/, '').trim() : null,
            cliente: clienteNombre,
            telefono: clienteTelefono,
            direccion: clienteDireccion,
            lat: coords.lat,
            lng: coords.lng,
            total,
            metodo_pago: metodoPago,
            notas,
            items: items.length > 0 ? items : [{ nombre: "Pedido PedidosYa", cantidad: 1, precio: total, adicionales: [] }]
        };

        console.log(`✨ [MMM System Linker] Pedido #${payload.numero_real || idStr} (${rawStatus} ➔ ${estadoMmm}). Enviando a MMM SYSTEM...`, payload);

        // Manejar envío verificando contexto válido de la extensión
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
            chrome.runtime.sendMessage({ action: "SEND_PEDIDO_SUPABASE", payload }, (res) => {
                if (chrome.runtime.lastError) {
                    console.warn("Aviso extensión:", chrome.runtime.lastError.message);
                    return;
                }
                if (res && res.success) {
                    console.log(`✅ [MMM System Linker] Pedido #${res.numeroPedido || idStr} actualizado a '${estadoMmm}' en el panel.`);
                    ultimosEstados.set(idStr, { estadoMmm, numeroReal, clienteDireccion });
                } else {
                    console.error(`❌ [MMM System Linker] Error actualizando pedido #${idStr}:`, res?.error);
                }
            });
        }

    } catch (e) {
        console.error("Error parseando orden interceptada:", e);
    }
}
