// Shared Leaflet interactions for Global and the Pi touchscreen.
window.drawJourneyNodes = function (map, layers, events, presses, options = {}) {
    const groups = new Map();
    const pressesByEvent = new Map();
    for (const press of presses) {
        const group = pressesByEvent.get(press.eventId) || [];
        group.push(press.id);
        pressesByEvent.set(press.eventId, group);
    }
    for (const event of events) {
        if (event.route.length > 1) {
            L.polyline(event.route, {color: '#17623d', weight: 3}).addTo(layers);
        }
        const key = event.point.join(',');
        const group = groups.get(key) || [];
        for (const id of pressesByEvent.get(event.id) || [event.id]) group.push({event, id});
        groups.set(key, group);
    }

    const spread = L.layerGroup().addTo(layers);
    let expanded;
    const title = event => event.localTime + ' · ' + event.title;

    function markerAt(position, label, count, active, targetLayer, sequence) {
        const size = options.ordered && !count ? 26 : 32;
        const icon = L.divIcon({
            className: '',
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2],
            html: '<span class="' + (options.revealActive && active ? 'journey-node-reveal' : '') + '" style="box-sizing:border-box;display:grid;place-items:center;width:100%;height:100%;border:2px solid #171717;border-radius:50%;background:' +
                (active ? '#00ff00' : '#fff') + ';color:#171717;font:700 13px system-ui">' +
                (count || sequence || '•') + '</span>'
        });
        const marker = L.marker(position, {icon, title: label}).addTo(targetLayer);
        const element = marker.getElement();
        element.setAttribute('aria-label', label);
        element.addEventListener('keydown', key => {
            if (key.key === ' ') {
                key.preventDefault();
                marker.fire('click');
            }
        });
        return marker;
    }

    function showNode(node, position, targetLayer, sequence) {
        const marker = markerAt(position, title(node.event), 0, options.activeId === node.event.id, targetLayer, sequence);
        if (options.ordered) {
            marker.bindTooltip(title(node.event), {direction: "top", offset: [0, -14]});
            marker.on("click", () => options.onSelect?.(node.event.id));
            return marker;
        }
        const content = document.createElement('div');
        const heading = document.createElement('strong');
        heading.textContent = title(node.event);
        content.append(heading);
        if (options.jumpLabel) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = options.jumpLabel;
            button.style.cssText = 'display:block;margin-top:8px;text-decoration:underline;min-height:28px';
            button.addEventListener('click', () => options.onSelect?.(node.event.id));
            content.append(button);
        }
        marker.bindPopup(content, {
            autoPan: options.autoPan !== false,
            className: options.popupClass || '',
            offset: [0, -12],
        });
        if (!options.jumpLabel) marker.on('click', () => options.onSelect?.(node.event.id));
        return marker;
    }

    function collapse() {
        spread.clearLayers();
        expanded = undefined;
    }
    map.on('click zoomstart', collapse);
    layers.once('remove', () => map.off('click zoomstart', collapse));

    for (const group of groups.values()) {
        const origin = group[0].event.point;
        if (group.length === 1) {
            const marker = showNode(group[0], origin, layers);
            if (options.openActive && group[0].event.id === options.activeId) marker.openPopup();
            continue;
        }
        const count = group.length;
        const cluster = markerAt(origin, options.groupLabel?.(count) || String(count), count,
            group.some(node => node.event.id === options.activeId), layers);
        cluster.on('click', () => {
            const wasExpanded = expanded === cluster;
            collapse();
            if (wasExpanded) return;
            if (options.ordered) {
                const zoom = Math.max(map.getZoom(), 17);
                const center = options.centerForPoint?.(origin, zoom) || origin;
                map.setView(center, zoom, {animate: false});
            }
            expanded = cluster;
            const center = map.latLngToLayerPoint(origin);
            let index = 0;
            const sequencePoints = [];
            for (let ring = 1; index < count; ring++) {
                const radius = (options.ordered ? 48 : 36) + 33 * (ring - 1);
                const slots = Math.min(count - index, Math.floor(2 * Math.PI * radius / 36));
                for (let slot = 0; slot < slots; slot++) {
                    const angle = 2 * Math.PI * slot / slots - Math.PI / 2;
                    const offset = L.point(Math.cos(angle) * radius, Math.sin(angle) * radius);
                    const position = map.layerPointToLatLng(center.add(offset));
                    if (options.ordered) {
                        sequencePoints.push(position);
                    } else {
                        L.polyline([origin, position], {
                            color: '#555', weight: 1, dashArray: '2 4', interactive: false,
                        }).addTo(spread);
                    }
                    const node = group[index++];
                    showNode(node, position, spread, options.ordered ? index : undefined);
                }
            }
            if (sequencePoints.length > 1) {
                L.polyline(sequencePoints, {
                    color: '#17623d', weight: 2, opacity: 0.85, dashArray: '4 5', interactive: false,
                }).addTo(spread);
            }
        });
    }
};
