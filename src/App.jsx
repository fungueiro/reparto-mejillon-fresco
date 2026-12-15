import { useState, useMemo, useEffect, useRef, Fragment } from "react";
import * as XLSX from "xlsx";
import {
  cargarEstadoRemoto, guardarEstadoRemoto, cargarFotosRemoto, guardarFotosRemoto, iniciarSesion, cerrarSesion, cambiarPass,
  listarBarcos, entrarPatron, cambiarPinBarco, contarBarcosSinPin, rolActual,
} from "./supabaseClient";

/* Caché local por rol. El socio recibe un estado PARCIAL (solo su barco en el
   historial y en los rechazos, marcado con _soloBarco): nunca debe pisar la
   caché de la oficina ni llegar a guardarse en el servidor. */
const CACHE_OFICINA = "mejillon-state";
const CACHE_SOCIO   = "mejillon-state-socio";
const claveCache = () => (rolActual() === "patron" ? CACHE_SOCIO : CACHE_OFICINA);

const GlobalStyles = () => (
  <style>{`
    @import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;600;700;800&family=DM+Mono:wght@400;500&family=Barlow:wght@400;500;600&display=swap');
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: 'Barlow', sans-serif; background: #0f1923; }
    .mono { font-family: 'DM Mono', monospace; }
    .cond { font-family: 'Barlow Condensed', sans-serif; }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: #1a2a3a; }
    ::-webkit-scrollbar-thumb { background: #2d4a6a; border-radius: 3px; }
    .fade-in { animation: fadeIn .25s ease; }
    @keyframes fadeIn { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:none; } }
    input[type=number]::-webkit-inner-spin-button,
    input[type=number]::-webkit-outer-spin-button { opacity: 1; }
    input, select { color-scheme: dark; }
    @media print {
      body { background: white !important; }
      .no-print { display: none !important; }
      .print-header { display: block !important; }
      table { border-collapse: collapse; width: 100%; }
      th { background: #1a3a5c !important; color: white !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      th, td { border: 1px solid #ccc !important; padding: 6px 10px !important; font-size: 11px !important; color: black !important; }
      tr:nth-child(even) td { background: #f5f5f5 !important; }
    }
    .print-header { display: none; }
  `}</style>
);

/* ── LÓGICA DE NEGOCIO ─────────────────────────────────────── */
const uid = () => Math.random().toString(36).slice(2, 9);
const hoy = () => new Date().toISOString().slice(0, 10);

const getCiclos  = (b) => (b <= 3 ? 1 : b <= 6 ? 2 : 3);
const isEspecial = (b) => b >= 0.5 && b <= 1;
// CAMBIO 1: cupo proporcional — 0.5bat→300, 1bat→600
const getCupoCiclo = (b) =>
  isEspecial(b) ? Math.round(b * 300 * 2) : Math.round((b * 300) / getCiclos(b));

const recalc = (arr) => arr.map((s, i) => ({ ...s, posicion: i + 1 }));

/* ── ORDEN CRONOLÓGICO DE LA COLA ──────────────────────────
   Cada slot guarda en `ultimoTurno` la fecha (YYYY-MM-DD) del pedido en el que
   completó su último turno, es decir, cuándo rotó al final de la lista. Con eso
   la cola queda ordenada por antigüedad de turno y un pedido que se registra
   días o semanas TARDE puede recolocar al barco en el sitio que le habría
   tocado si se hubiese registrado el propio día del pedido: por detrás de los
   barcos que rotaron antes o ese mismo día, y por DELANTE de los que ya han
   rotado después. Con la fecha de hoy (caso normal) equivale a ir al final. */
const turnoFecha = (s) => s.ultimoTurno || "";

// ¿Este pedido llega con retraso? (hay turnos ya registrados posteriores a su fecha)
function esPedidoRetro(fecha, slots, historial) {
  if (!fecha) return false;
  return (slots || []).some((s) => turnoFecha(s) > fecha) ||
         (historial || []).some((p) => (p.fecha || "") > fecha);
}

// Inserta en `arr` un slot que acaba de completar su turno con fecha `fecha`,
// justo delante del primer barco que rotó DESPUÉS de esa fecha.
function insertPorTurno(arr, slot, fecha) {
  const f = fecha || hoy();
  const idx = arr.findIndex((s) => turnoFecha(s) > f);
  if (idx === -1) arr.push(slot);
  else arr.splice(idx, 0, slot);
  return arr;
}

// Rota el slot que está al frente al lugar que le corresponde por fecha,
// dejándolo marcado con el turno consumido en `fecha`.
function rotarFrente(arr, extra, fecha) {
  const [s, ...rest] = arr;
  return recalc(insertPorTurno(rest, { ...s, ...extra, ultimoTurno: fecha || hoy() }, fecha));
}

function isBoatFullyClosed(cierres, barcoId, barcos) {
  const activos = cierres.filter((x) => x.barcoId === barcoId && !x.fechaFin);
  if (activos.length === 0) return false;
  const b = barcos?.find((x) => x.id === barcoId);
  if (!b) return false;
  const totalCerradas = activos.reduce((s, c) => s + (c.bateasCerradas || 0), 0);
  return totalCerradas >= b.numBateas;
}

// Total de bateas cerradas (cierres activos) de un barco
function bateasCerradasActivas(cierres, barcoId) {
  return cierres
    .filter((c) => c.barcoId === barcoId && !c.fechaFin)
    .reduce((s, c) => s + (c.bateasCerradas || 0), 0);
}

/* Acumulado POR CALIDAD: un cierre reabierto guarda en porCalidad[calidadId]
   { acumulado, consumido, borrado }. Las listas trabajan sobre una "vista" de la
   calidad activa (cupoAcumulado/cupoConsumido de esa calidad), y los cambios se
   devuelven al cierre global con fusionarCierres. Cierres antiguos sin porCalidad
   se usan tal cual (mismo acumulado en todas las calidades, como antes). */
function vistaCierres(cierres, calidadId) {
  return (cierres || []).map((c) => {
    if (!c.porCalidad) return c;
    const pc = c.porCalidad[calidadId] || {};
    const v = { ...c, cupoAcumulado: pc.acumulado || 0, cupoConsumido: pc.consumido || 0 };
    if (pc.borrado) v.acumuladoBorradoPorRechazo = true; else delete v.acumuladoBorradoPorRechazo;
    return v;
  });
}
function fusionarCierres(globales, vista, calidadId) {
  const porId = new Map((globales || []).map((c) => [c.id, c]));
  return (vista || []).map((v) => {
    const g = porId.get(v.id);
    if (!g || !g.porCalidad) return v;
    // Desde una lista solo cambia lo consumido (y el borrado por rechazos) de su calidad.
    const pc = { ...(g.porCalidad[calidadId] || { acumulado: 0 }), consumido: v.cupoConsumido || 0 };
    if (v.acumuladoBorradoPorRechazo) pc.borrado = true; else delete pc.borrado;
    return { ...g, porCalidad: { ...g.porCalidad, [calidadId]: pc } };
  });
}

// Suma de todos los acumulados pendientes de un barco (cierres reabiertos)
function acumuladoPendiente(barcoId, cierres) {
  return cierres
    .filter((c) => c.barcoId === barcoId && c.fechaFin && c.cupoAcumulado > c.cupoConsumido)
    .reduce((s, c) => s + (c.cupoAcumulado - c.cupoConsumido), 0);
}

// Cupo NORMAL del slot, reducido si hay cierre parcial activo
function cupoNormalSlot(slot, cierres, barcos) {
  const base = Math.max(0, slot.cupoCiclo + slot.ajusteBolsas);
  const cerradas = bateasCerradasActivas(cierres, slot.barcoId);
  if (cerradas > 0 && barcos) {
    const b = barcos.find((x) => x.id === slot.barcoId);
    if (b) {
      const open = Math.max(0, b.numBateas - cerradas);
      if (open <= 0) return 0;
      return Math.max(0, Math.round((open / b.numBateas) * base));
    }
  }
  return base;
}

// Cupo efectivo = cupo normal + acumulado pendiente (SUMA, opción A)
function getEfectivo(slot, cierres, barcos) {
  return cupoNormalSlot(slot, cierres, barcos) + acumuladoPendiente(slot.barcoId, cierres);
}

function getRestante(slot, cierres, barcos) {
  return getEfectivo(slot, cierres, barcos) - slot.bolsasEntregadas;
}

// Mueve un slot al final del bloque "cobrando" (no al principio)
function insertAlFinalDeCobrando(arr, slot) {
  const firstNonCob = arr.findIndex((s) => s.estado !== "cobrando");
  if (firstNonCob === -1) { arr.push(slot); }
  else { arr.splice(firstNonCob, 0, slot); }
}

function processAssignment(slots, barcos, cierres, slotId, bolsas, fechaPedido) {
  const fechaTurno = fechaPedido || hoy();
  let arr = slots.map((s) => ({ ...s }));
  let nc  = cierres.map((c) => ({ ...c }));
  const idx = arr.findIndex((s) => s.id === slotId);
  if (idx < 0) return { newSlots: arr, newCierres: nc };

  const slot  = arr[idx];
  const barco = barcos.find((b) => b.id === slot.barcoId);

  // Acumulado pendiente y cupo normal
  const acumTotal = acumuladoPendiente(slot.barcoId, nc);
  const normalEfectivo = cupoNormalSlot(slot, nc, barcos);
  const combinedEfectivo = normalEfectivo + acumTotal;

  const totalEntregado = slot.bolsasEntregadas + bolsas;
  const remCombined = combinedEfectivo - totalEntregado;

  // Consumir acumulado primero (cierres más antiguos primero)
  let restoBolsas = bolsas;
  const acumIdxs = nc
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c.barcoId === slot.barcoId && c.fechaFin && c.cupoAcumulado > c.cupoConsumido)
    .sort((a, b) => (a.c.fechaInicio || "").localeCompare(b.c.fechaInicio || ""));
  // Pero el acumulado se consume DESPUÉS de la parte normal ya entregada en ciclos anteriores;
  // en la práctica: consumimos del acumulado lo que exceda el cupo normal ya servido.
  // Para simplificar y ser consistente: el acumulado se consume primero en este reparto.
  for (const { i } of acumIdxs) {
    if (restoBolsas <= 0) break;
    const rem = nc[i].cupoAcumulado - nc[i].cupoConsumido;
    const consume = Math.min(rem, restoBolsas);
    nc[i] = { ...nc[i], cupoConsumido: nc[i].cupoConsumido + consume };
    restoBolsas -= consume;
  }

  /* Caso: queda cupo combinado ≥ 200 → sigue cobrando */
  if (remCombined >= 200) {
    // Ancla para la "vuelta atrás": si el barco ENTRA a cobrando desde una
    // posición que no es la 1ª, recordamos el id del slot que tenía justo
    // delante. Así, si más adelante rechaza un pedido estando cobrando al
    // frente, puede volver detrás de ese mismo barco (Opción 2). Si ya estaba
    // cobrando, conservamos su ancla original; si saltó desde la 1ª posición,
    // no hay ancla (null).
    const wasCobrando = slot.estado === "cobrando";
    const ancla = wasCobrando
      ? (slot.anclaId ?? null)
      : (idx > 0 ? arr[idx - 1].id : null);
    arr[idx] = { ...slot, bolsasEntregadas: totalEntregado, estado: "cobrando", anclaId: ancla };
    const [s] = arr.splice(idx, 1);
    insertAlFinalDeCobrando(arr, s);
    return { newSlots: recalc(arr), newCierres: nc };
  }

  /* Rota al final. El ajuste al siguiente ciclo solo afecta al cupo NORMAL. */
  const normalConsumido = Math.max(0, totalEntregado - acumTotal);
  const normalRem = normalEfectivo - normalConsumido; // + remanente / - exceso
  const ajuste = normalRem;
  // El saldo va al siguiente ciclo del barco que NO esté cobrando: si se le
  // suma a uno que está a mitad de cobro, un exceso puede dejarle sin cupo y
  // atascado en cabeza (cobrando con restante ≤ 0).
  const sib = arr.filter((s) => s.barcoId === slot.barcoId && s.id !== slotId && s.estado !== "cobrando")
                 .sort((a, b) => a.posicion - b.posicion)[0];
  if (sib && ajuste !== 0)
    arr = arr.map((s) => s.id === sib.id ? { ...s, ajusteBolsas: s.ajusteBolsas + ajuste } : s);
  const nextEstado = barco && isEspecial(barco.numBateas) ? "saltando_turno" : "en_espera";
  const selfAjuste = !sib && ajuste !== 0 ? ajuste : 0;
  arr = arr.map((s) =>
    s.id === slotId
      ? { ...s, bolsasEntregadas: 0, ajusteBolsas: selfAjuste, estado: nextEstado, anclaId: null, ultimoTurno: fechaTurno }
      : s
  );
  const removed = arr.splice(arr.findIndex((s) => s.id === slotId), 1)[0];
  // No va siempre al final: va al final de los turnos de SU fecha, para que un
  // pedido registrado con retraso quede delante de los barcos servidos después.
  insertPorTurno(arr, removed, fechaTurno);
  return { newSlots: recalc(arr), newCierres: nc };
}

/* ── PEDIDO COMO FUNCIONES PURAS ─────────────────────────────
   Mismo comportamiento que antes tenían "Proponer" y "Confirmar" dentro de
   TabPedido; separado para poder REPETIR pedidos al corregir el historial. */

// Preparación al proponer un pedido: cierra turnos de "cobrando" sin cupo,
// adelanta los que saltan turno y rota los bloqueados (cupo ≤ 0, sin acumulado).
function prepararCola(slots, barcos, cierres, fecha) {
  let cur = [...slots]; let changed = false;
  // FIX: un barco "cobrando" que ya no tiene cupo (restante ≤ 0) nunca sale
  // en candidatos ni lo rota el bucle de bloqueados, y se quedaba anclado en
  // su puesto. Se cierra su turno como si sirviese 0 bolsas: rota a su sitio
  // y el exceso/remanente pasa a su siguiente ciclo, igual que un pedido.
  cur.filter((s) =>
    s.estado === "cobrando" &&
    getRestante(s, cierres, barcos) <= 0 &&
    !isBoatFullyClosed(cierres, s.barcoId, barcos)
  ).forEach((s) => {
    cur = processAssignment(cur, barcos, cierres, s.id, 0, fecha).newSlots;
    changed = true;
  });
  // Avanza barcos saltando_turno al frente
  while (cur.length > 0 && cur[0].estado === "saltando_turno") {
    cur = rotarFrente(cur, { estado: "en_espera", bolsasEntregadas: 0, ajusteBolsas: 0 }, fecha);
    changed = true;
  }
  // FIX: avanza barcos bloqueados (cupo ≤ 0, sin acumulado, no cobrando) al final
  let safety = 0;
  while (cur.length > 0 && safety < 20) {
    const front = cur[0];
    const restante = getRestante(front, cierres, barcos);
    const acum     = acumuladoPendiente(front.barcoId, cierres);
    const esCerradoTotal = isBoatFullyClosed(cierres, front.barcoId, barcos);
    if (restante <= 0 && acum <= 0 && front.estado !== "cobrando" && !esCerradoTotal) {
      // Perdona deuda y rota al lugar que le toca por fecha
      cur = rotarFrente(cur, { bolsasEntregadas: 0, ajusteBolsas: Math.max(0, front.ajusteBolsas), estado: "en_espera" }, fecha);
      changed = true;
      safety++;
    } else break;
  }
  return { slots: cur, changed };
}

// Confirmación de un pedido. asigs = [{ slotId, barcoId, barcoNombre, resultado, bolsas }].
// Devuelve el estado nuevo (slots, cierres, rechazos), las líneas del historial
// (los que sirven) y el registro de los que rechazan (rechazados).
function aplicarPedidoFresco(estado, asigs, { barcos, calidadId, fecha }) {
  const slots = estado.slots, rechazos = estado.rechazos || {};
  let ns = [...slots]; let nc = [...estado.cierres];
  let nuevosRechazos = { ...rechazos };
  const lineas = [];
  const rechazados = [];   // registro permanente de cada rechazo de este pedido

  // Guardar qué slots estaban cobrando ANTES de procesar este pedido
  const cobrandoAntes = new Set(slots.filter((s) => s.estado === "cobrando").map((s) => s.id));

  asigs.forEach((asig) => {
    const key = `${calidadId}:${asig.barcoId}`;
    if (asig.resultado === "aceptado") {
      const b = parseInt(asig.bolsas) || 0;
      if (b > 0) {
        const acumAntes = acumuladoPendiente(asig.barcoId, nc);
        const r = processAssignment(ns, barcos, nc, asig.slotId, b, fecha);
        ns = r.newSlots; nc = r.newCierres;
        // Parte de las bolsas que salió del acumulado de cierres (no cuenta para las vueltas).
        const deAcum = Math.max(0, acumAntes - acumuladoPendiente(asig.barcoId, nc));
        lineas.push({ barcoNombre: asig.barcoNombre, bolsas: b, barcoId: asig.barcoId, slotId: asig.slotId,
          ...(deAcum > 0 ? { bolsasAcumulado: deAcum } : {}) });
        nuevosRechazos[key] = 0;
      }
    } else if (asig.resultado === "rechazado") {
      const acumPend = acumuladoPendiente(asig.barcoId, nc);
      const reg = {
        barcoNombre: asig.barcoNombre, barcoId: asig.barcoId, slotId: asig.slotId,
        posicion: asig.posicion ?? null, cupoOfrecido: parseInt(asig.cupoDisp) || 0,
        acumuladoPendiente: acumPend,
      };
      rechazados.push(reg);
      if (acumPend > 0) {
        const cuenta = (nuevosRechazos[key] || 0) + 1;
        reg.rechazosSeguidos = Math.min(cuenta, 3);
        if (cuenta >= 3) {
          reg.acumuladoBorrado = true;
          nc = nc.map((c) =>
            c.barcoId === asig.barcoId && c.fechaFin && c.cupoAcumulado > c.cupoConsumido
              ? { ...c, cupoConsumido: c.cupoAcumulado, acumuladoBorradoPorRechazo: true }
              : c
          );
          nuevosRechazos[key] = 0;
          ns = ns.map((s) => {
            if (s.barcoId !== asig.barcoId) return s;
            const cupoNorm = Math.max(0, s.cupoCiclo + s.ajusteBolsas);
            const queda    = cupoNorm - s.bolsasEntregadas;
            if (queda <= 0 || s.estado === "cobrando") {
              return { ...s, bolsasEntregadas: 0, ajusteBolsas: Math.max(0, s.ajusteBolsas), estado: "en_espera" };
            }
            return s;
          });
          const afectados   = ns.filter((s) => s.barcoId === asig.barcoId && s.estado === "en_espera" && s.bolsasEntregadas === 0);
          const noAfectados = ns.filter((s) => !(s.barcoId === asig.barcoId && afectados.find((a) => a.id === s.id)));
          ns = [...noAfectados];
          afectados.forEach((s) => insertPorTurno(ns, { ...s, ultimoTurno: fecha }, fecha));
          ns = recalc(ns);
        } else {
          nuevosRechazos[key] = cuenta;
        }
      } else {
        // NORMA "vuelta atrás" (Opción 2): un barco que saltó al frente para
        // cobrar (guarda anclaId) y ahora RECHAZA el pedido estando cobrando,
        // vuelve a colocarse justo detrás de su barco-ancla, conservando el
        // cupo ya servido este turno (no se resetea bolsasEntregadas).
        const slotActual = ns.find((s) => s.id === asig.slotId);
        if (slotActual && slotActual.estado === "cobrando" &&
            cobrandoAntes.has(asig.slotId) && slotActual.anclaId) {
          const idxC = ns.findIndex((s) => s.id === asig.slotId);
          const [cSlot] = ns.splice(idxC, 1);
          const limpio  = { ...cSlot, estado: "en_espera", anclaId: null };
          const anclaIdx = ns.findIndex((s) => s.id === cSlot.anclaId);
          if (anclaIdx >= 0) ns.splice(anclaIdx + 1, 0, limpio);
          else ns.push(limpio); // fallback: ancla ya no está → al final
          ns = recalc(ns);
        }
      }
    }
  });

  // ── POST-PROCESO: si hay barcos que acaban de servir y siguen cobrando,
  // mover al final del bloque cobrando los que rechazaron estando cobrando.
  // Así el que sirvió queda siempre por delante del que rechazó.
  const recienCobrando = new Set(
    asigs
      .filter((a) => a.resultado === "aceptado")
      .map((a) => a.slotId)
      .filter((id) => ns.find((s) => s.id === id)?.estado === "cobrando")
  );

  if (recienCobrando.size > 0) {
    const rechazadosCobrando = asigs.filter(
      (a) => a.resultado === "rechazado" && cobrandoAntes.has(a.slotId) &&
             ns.find((s) => s.id === a.slotId)?.estado === "cobrando"
    );
    rechazadosCobrando.forEach((asig) => {
      const idx = ns.findIndex((s) => s.id === asig.slotId);
      if (idx < 0) return;
      const [slot] = ns.splice(idx, 1);
      insertAlFinalDeCobrando(ns, slot);
    });
    if (rechazadosCobrando.length > 0) ns = recalc(ns);
  }

  return { slots: ns, cierres: nc, rechazos: nuevosRechazos, lineas, rechazados };
}

/* ── CORRECCIÓN DE PEDIDOS: FOTOS Y RECÁLCULO EXACTO ─────────
   Al proponer un pedido se guarda una foto compacta del estado (lista de la
   calidad, cierres, rechazos y bateas de cada barco) y, al confirmar, las
   decisiones. Para corregir un pedido se rehace la lista desde esa foto
   repitiendo los pedidos posteriores de la misma calidad con sus mismas
   decisiones, y se conservan los cambios hechos ENTRE pedidos (altas/bajas,
   bateas, cierres, pedidos de otras calidades). Solo se guardan fotos de los
   últimos MAX_FOTOS pedidos de cada calidad. */
const MAX_FOTOS = 30;
const CAMPOS_SLOT = ["id", "barcoId", "numeroCiclo", "cupoCiclo", "bolsasEntregadas", "ajusteBolsas", "estado", "anclaId", "ultimoTurno"];
const fotoSlots = (slots) =>
  [...slots].sort((a, b) => a.posicion - b.posicion).map((s) => CAMPOS_SLOT.map((k) => (s[k] === undefined ? null : s[k])));
const desdeFotoSlots = (foto) =>
  foto.map((v, i) => {
    const s = { posicion: i + 1 };
    CAMPOS_SLOT.forEach((k, j) => { if (v[j] !== null || k === "anclaId") s[k] = v[j]; });
    return s;
  });
const fotoAsigs = (asigs) => asigs.map((a) => [a.slotId, a.barcoId, a.barcoNombre, a.resultado, String(a.bolsas ?? "")]);
const desdeFotoAsigs = (f) => f.map(([slotId, barcoId, barcoNombre, resultado, bolsas]) => ({ slotId, barcoId, barcoNombre, resultado, bolsas }));
const barcosDeFoto = (f) => f.barcos.map(([id, numBateas]) => ({ id, numBateas, activo: true }));
const fotosDeCalidad = (fotos, calidadId) =>
  Object.entries(fotos || {}).filter(([, f]) => f.calidadId === calidadId).map(([id, f]) => ({ id, ...f })).sort((a, b) => a.ts - b.ts);
const podarFotos = (fotos, calidadId) => {
  const sobran = new Set(fotosDeCalidad(fotos, calidadId).slice(0, -MAX_FOTOS).map((f) => f.id));
  return sobran.size ? Object.fromEntries(Object.entries(fotos).filter(([id]) => !sobran.has(id))) : fotos;
};

// Ejecuta un pedido desde un estado: preparación ("Proponer") + confirmación.
function correrPedido(estado, asigs, barcos, calidadId, fecha) {
  const prep = prepararCola(estado.slots, barcos, estado.cierres, fecha).slots;
  const r = aplicarPedidoFresco({ slots: prep, cierres: estado.cierres, rechazos: estado.rechazos }, asigs, { barcos, calidadId, fecha });
  return { prep, ...r };
}

// Lleva al estado repetido (`nuevo`) los cambios hechos fuera de los pedidos:
// la diferencia entre lo que dejó el pedido original (`esperado`) y lo que había
// después (`real`). Devuelve null si alguien reordenó la lista a mano.
function mezclarExternos(nuevo, esperado, real) {
  // Slots
  const mEsp = new Map(esperado.slots.map((s) => [s.id, s]));
  const mReal = new Map(real.slots.map((s) => [s.id, s]));
  const ordReal = [...real.slots].sort((a, b) => a.posicion - b.posicion);
  const ordEsp = [...esperado.slots].sort((a, b) => a.posicion - b.posicion);
  const comunesR = ordReal.map((s) => s.id).filter((id) => mEsp.has(id));
  const comunesE = ordEsp.map((s) => s.id).filter((id) => mReal.has(id));
  if (comunesR.join() !== comunesE.join()) return null;
  const NUM = ["bolsasEntregadas", "ajusteBolsas"];
  let slots = [...nuevo.slots].sort((a, b) => a.posicion - b.posicion)
    .filter((s) => !mEsp.has(s.id) || mReal.has(s.id))
    .map((s) => {
      const e = mEsp.get(s.id), r = mReal.get(s.id);
      if (!e || !r) return s;
      const out = { posicion: s.posicion };
      new Set([...Object.keys(r), ...Object.keys(s), ...Object.keys(e)]).forEach((k) => {
        if (k === "posicion") return;
        let v;
        if (NUM.includes(k)) v = (s[k] || 0) + (r[k] || 0) - (e[k] || 0);
        // Cambiado fuera de los pedidos → manda el valor real; si no, el de la repetición.
        else v = JSON.stringify(r[k] ?? null) !== JSON.stringify(e[k] ?? null) ? r[k] : s[k];
        if (v !== undefined) out[k] = v;
      });
      return out;
    });
  ordReal.forEach((r, i) => {
    if (mEsp.has(r.id) || slots.some((s) => s.id === r.id)) return;
    const sig = ordReal.slice(i + 1).find((x) => mEsp.has(x.id));
    const idx = sig ? slots.findIndex((s) => s.id === sig.id) : -1;
    if (idx < 0) slots.push({ ...r }); else slots.splice(idx, 0, { ...r });
  });
  // Cierres (globales: también los tocan pedidos de otras calidades)
  const cEsp = new Map(esperado.cierres.map((c) => [c.id, c]));
  const cNue = new Map(nuevo.cierres.map((c) => [c.id, c]));
  const cierres = real.cierres.map((r) => {
    const e = cEsp.get(r.id), n = cNue.get(r.id);
    if (!e || !n) return r;
    const out = { ...r };
    out.cupoConsumido = (n.cupoConsumido || 0) + (r.cupoConsumido || 0) - (e.cupoConsumido || 0);
    if (!!r.acumuladoBorradoPorRechazo === !!e.acumuladoBorradoPorRechazo) {
      if (n.acumuladoBorradoPorRechazo) out.acumuladoBorradoPorRechazo = true; else delete out.acumuladoBorradoPorRechazo;
    }
    return out;
  });
  // Rechazos (contadores por "calidad:barco")
  const rechazos = { ...real.rechazos };
  new Set([...Object.keys(nuevo.rechazos), ...Object.keys(esperado.rechazos)]).forEach((k) => {
    const v = (nuevo.rechazos[k] || 0) + (real.rechazos[k] || 0) - (esperado.rechazos[k] || 0);
    rechazos[k] = Math.max(0, v);
  });
  return { slots: recalc(slots), cierres, rechazos };
}

// Recálculo EXACTO al corregir el pedido `pedidoId` con nuevas decisiones.
// Devuelve { estado, fotos } con el estado final y las fotos rehechas, null si
// faltan fotos o hubo reordenaciones a mano, o { error } si algún barco que
// sirvió de verdad no habría podido servir con la corrección.
function recalcularPedidosFresco(fotos, calidadId, estadoActual, pedidoId, nuevasAsigs, slotCorregido) {
  const orden = fotosDeCalidad(fotos, calidadId);
  const k = orden.findIndex((f) => f.id === pedidoId);
  if (k < 0) return null;
  const servible = (slots, id) => { const s = slots.find((x) => x.id === id); return !!s && s.estado !== "saltando_turno"; };
  let estado = { slots: desdeFotoSlots(orden[k].slots), cierres: orden[k].cierres, rechazos: orden[k].rechazos };
  const nuevas = {};
  for (let j = k; j < orden.length; j++) {
    const f = orden[j];
    const barcos = barcosDeFoto(f);
    const asigsOrig = desdeFotoAsigs(f.asigs);
    const asigs = j === k ? nuevasAsigs : asigsOrig;
    const antes = { slots: desdeFotoSlots(f.slots), cierres: f.cierres, rechazos: f.rechazos };
    const esperado = correrPedido(antes, asigsOrig, barcos, calidadId, f.fecha);
    const nuevo = correrPedido(estado, asigs, barcos, calidadId, f.fecha);
    // Los que sirvieron de verdad tienen que poder servir también en la repetición.
    for (const a of asigs) {
      if (a.resultado !== "aceptado" || !(parseInt(a.bolsas) > 0)) continue;
      const ok = servible(nuevo.prep, a.slotId);
      const corregido = j === k && a.slotId === slotCorregido;
      if (!ok && (corregido || servible(esperado.prep, a.slotId))) return { error: a.barcoId, fecha: f.fecha };
    }
    nuevas[f.id] = { ...fotos[f.id], slots: fotoSlots(estado.slots), cierres: estado.cierres, rechazos: estado.rechazos, asigs: fotoAsigs(asigs) };
    const real = j + 1 < orden.length
      ? { slots: desdeFotoSlots(orden[j + 1].slots), cierres: orden[j + 1].cierres, rechazos: orden[j + 1].rechazos }
      : estadoActual;
    estado = mezclarExternos(nuevo, esperado, real);
    if (!estado) return null;
  }
  return { estado, fotos: { ...fotos, ...nuevas }, pedidosRecalculados: orden.length - k };
}

function makeSlotsForBarco(barco, startPos) {
  const n = getCiclos(barco.numBateas);
  const cupo = getCupoCiclo(barco.numBateas);
  return Array.from({ length: n }, (_, i) => ({
    id: uid(), barcoId: barco.id, numeroCiclo: i + 1,
    cupoCiclo: cupo, bolsasEntregadas: 0, ajusteBolsas: 0,
    posicion: startPos + i, estado: "en_espera",
  }));
}

/* ── CÁLCULO AUTOMÁTICO DE CUPO ACUMULADO ─────────────────── */
// Fórmula: (Σ bolsas servidas DESDE apertura del cierre ÷ bateas abiertas) × bateas cerradas
function calcularCupoAcumulado(cierre, fechaFin, cierres, barcos, historial) {
  if (!cierre || !fechaFin) return { totalBolsas: 0, bateasAbiertas: 0, ratePorBatea: 0, cupo: 0 };

  const desde = cierre.fechaInicio || "";

  // Pedidos de ESTA calidad con fecha entre el día del cierre y el de reapertura
  // (ambos incluidos). La fecha del pedido es su fecha efectiva (también si se
  // registró con retraso).
  const totalBolsas = historial
    .filter((p) => (p.fecha || "") >= desde && (p.fecha || "") <= fechaFin)
    .reduce((sum, p) => sum + p.lineas.reduce((s, l) => s + l.bolsas, 0), 0);

  // Bateas abiertas: las de los barcos activos (también los marcados sin
  // producto) menos las cerradas por cierres que coinciden con este período.
  const totalBateas = barcos.filter((b) => b.activo).reduce((sum, b) => sum + b.numBateas, 0);

  const totalCerradas = cierres.reduce((sum, c) => {
    const cFin   = c.fechaFin || fechaFin;
    const solapa = (c.fechaInicio || "") <= fechaFin && cFin >= desde;
    return solapa ? sum + (c.bateasCerradas || 0) : sum;
  }, 0);

  const bateasAbiertas = Math.max(0.5, totalBateas - totalCerradas);
  const ratePorBatea   = totalBolsas > 0 ? totalBolsas / bateasAbiertas : 0;
  // CORRECCIÓN: multiplicar por las bateas que tenía cerradas este barco
  const cupo = Math.round(ratePorBatea * (cierre.bateasCerradas || 1));
  return { totalBolsas, bateasAbiertas, ratePorBatea: Math.round(ratePorBatea), cupo };
}

/* ── DATOS DEMO ────────────────────────────────────────────── */
const DEMO_BARCOS = [
  { id: "b1", nombre: "Nuevo Horizonte", numBateas: 2,   activo: true, pin: "1111" },
  { id: "b2", nombre: "Mar de Arousa", numBateas: 4,   activo: true, pin: "2222" },
  { id: "b3", nombre: "Santa María", numBateas: 1,   activo: true, pin: "3333" },
  { id: "b4", nombre: "Virgen del Carmen", numBateas: 7,   activo: true, pin: "4444" },
  { id: "b5", nombre: "San José", numBateas: 5.5, activo: true, pin: "5555" },
  { id: "b6", nombre: "Rosalía de Castro", numBateas: 0.5, activo: true, pin: "6666" },
  { id: "b7", nombre: "A Moureira", numBateas: 3,   activo: true, pin: "7777" },
];
function initSlots(barcos) {
  let pos = 1;
  return barcos.flatMap((b) => {
    const s = makeSlotsForBarco(b, pos); pos += s.length; return s;
  });
}

// Ajusta una lista de slots para que cada barco tenga exactamente sus ciclos
// (getCiclos), conservando los slots existentes y su orden. Añade los que
// falten (barcos nuevos o más ciclos) al final y descarta los sobrantes y los
// de barcos que ya no están en la flota. Usado al importar flota con bateas.
function reconcileSlots(prevSlots, barcosList) {
  const usado = {};
  barcosList.forEach((b) => { usado[b.id] = 0; });
  const out = [];
  // 1) Conservar slots existentes (en su orden) hasta el nº de ciclos objetivo
  prevSlots.forEach((s) => {
    const b = barcosList.find((x) => x.id === s.barcoId);
    if (!b) return;
    const target = getCiclos(b.numBateas);
    if (usado[b.id] < target) {
      usado[b.id] += 1;
      out.push({ ...s, numeroCiclo: usado[b.id], cupoCiclo: getCupoCiclo(b.numBateas) });
    }
  });
  // 2) Añadir los ciclos que falten (barcos nuevos o con más bateas) al final
  barcosList.forEach((b) => {
    const target = getCiclos(b.numBateas);
    for (let i = usado[b.id]; i < target; i++) {
      out.push({
        id: uid(), barcoId: b.id, numeroCiclo: i + 1,
        cupoCiclo: getCupoCiclo(b.numBateas), bolsasEntregadas: 0,
        ajusteBolsas: 0, posicion: 0, estado: "en_espera",
      });
    }
  });
  return recalc(out);
}

/* ── DESIGN TOKENS ─────────────────────────────────────────── */
const C = {
  bg: "#0f1923", surface: "#111e2b", border: "#1e3348", border2: "#2d4a6a",
  navy: "#1a2f45", accent: "#f59e0b", accentL: "#fbbf24",
  blue: "#3b82f6", green: "#10b981", red: "#ef4444", violet: "#8b5cf6",
  orange: "#f97316", text: "#e2eaf4", textMid: "#7a99b8", textDim: "#4a6882",
};

/* ── COMPONENTES BASE ──────────────────────────────────────── */
const ESTADO_CFG = {
  en_espera:      { bg: "#1a2f45", text: "#7a99b8", dot: "#3b82f6", label: "En espera" },
  cobrando:       { bg: "#2d1f00", text: "#f59e0b", dot: "#f59e0b", label: "⚡ Cobrando" },
  saltando_turno: { bg: "#1e1040", text: "#8b5cf6", dot: "#8b5cf6", label: "⏭ Salta turno" },
  excluido:       { bg: "#1e1040", text: "#8b5cf6", dot: "#8b5cf6", label: "🚫 Sin producto" },
};
function Badge({ estado }) {
  const c = ESTADO_CFG[estado] || ESTADO_CFG.en_espera;
  return (
    <span style={{ background: c.bg, color: c.text, padding: "2px 10px", borderRadius: 20,
      fontSize: 11, fontWeight: 600, letterSpacing: "0.04em",
      display: "inline-flex", alignItems: "center", gap: 5, border: `1px solid ${c.dot}30` }}>
      <span style={{ width: 6, height: 6, borderRadius: "50%", background: c.dot, display: "inline-block" }} />
      {c.label}
    </span>
  );
}
function Bar({ value, max, color = C.blue }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <div style={{ flex: 1, background: C.border, borderRadius: 4, height: 6, overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: color, borderRadius: 4, transition: "width .4s ease" }} />
      </div>
      <span className="mono" style={{ fontSize: 11, color: C.textMid, whiteSpace: "nowrap" }}>{value}/{max}</span>
    </div>
  );
}
function Btn({ children, onClick, color = C.blue, outline = false, small = false, disabled = false, style = {} }) {
  return (
    <button onClick={disabled ? undefined : onClick} style={{
      background: outline ? "transparent" : disabled ? "#1e3348" : color,
      color: disabled ? C.textDim : outline ? C.textMid : "#fff",
      border: outline ? `1px solid ${C.border2}` : disabled ? `1px solid ${C.border}` : "none",
      padding: small ? "5px 12px" : "8px 18px", borderRadius: 8,
      fontSize: small ? 12 : 13, fontWeight: 600, cursor: disabled ? "not-allowed" : "pointer",
      fontFamily: "'Barlow', sans-serif", opacity: disabled ? 0.5 : 1, ...style,
    }}>{children}</button>
  );
}
function Input({ value, onChange, type = "text", placeholder, style = {}, ...rest }) {
  return (
    <input type={type} value={value} onChange={onChange} placeholder={placeholder}
      style={{ background: C.navy, border: `1px solid ${C.border2}`, color: C.text,
        padding: "8px 12px", borderRadius: 8, fontSize: 13,
        fontFamily: "'Barlow', sans-serif", outline: "none", width: "100%", ...style }}
      {...rest} />
  );
}
function Sel({ value, onChange, children, style = {} }) {
  return (
    <select value={value} onChange={onChange}
      style={{ background: C.navy, border: `1px solid ${C.border2}`, color: C.text,
        padding: "8px 12px", borderRadius: 8, fontSize: 13,
        fontFamily: "'Barlow', sans-serif", outline: "none", width: "100%", ...style }}>
      {children}
    </select>
  );
}
function Card({ children, style = {} }) {
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 20, ...style }}>
      {children}
    </div>
  );
}
function SectionTitle({ children }) {
  return (
    <div className="cond" style={{ fontSize: 22, fontWeight: 800, color: C.text, letterSpacing: "0.02em", marginBottom: 16 }}>
      {children}
    </div>
  );
}
function Label({ children }) {
  return (
    <div style={{ fontSize: 11, fontWeight: 600, color: C.textDim, letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 6 }}>
      {children}
    </div>
  );
}
function DataTable({ cols, rows, empty = "Sin datos" }) {
  return (
    <div style={{ overflowX: "auto", borderRadius: 12, border: `1px solid ${C.border}` }}>
      <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 500 }}>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.key} style={{ background: "#0a1520", color: C.textDim, padding: "10px 14px",
                textAlign: c.right ? "right" : c.center ? "center" : "left",
                fontSize: 10, fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase",
                fontFamily: "'Barlow Condensed', sans-serif", borderBottom: `1px solid ${C.border}` }}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={cols.length} style={{ padding: 40, textAlign: "center", color: C.textDim, fontSize: 13 }}>{empty}</td></tr>
          ) : rows.map((row, i) => (
            <tr key={row._key ?? i} style={{ background: i % 2 === 0 ? C.surface : C.bg, borderBottom: `1px solid ${C.border}` }}>
              {cols.map((c) => (
                <td key={c.key} style={{ padding: "10px 14px", textAlign: c.right ? "right" : c.center ? "center" : "left", fontSize: 13, color: C.text }}>
                  {row[c.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── PANTALLA DE LOGIN ─────────────────────────────────────── */
function LoginScreen({ onClave, onPatron, onLoginOficinista, onLoginPatron }) {
  const [modo,   setModo]   = useState(null); // null | 'oficinista' | 'patron'
  const [pass,   setPass]   = useState("");
  const [barcoId,setBarcoId]= useState("");
  const [pin,    setPin]    = useState("");
  const [error,  setError]  = useState("");
  const [cargando, setCargando] = useState(false);
  // El desplegable se pide al servidor: devuelve solo id y nombre, ningún PIN.
  const [listaBarcos, setListaBarcos] = useState(null);

  useEffect(() => {
    if (modo !== "patron" || listaBarcos) return;
    let vivo = true;
    listarBarcos()
      .then((bs) => { if (vivo) setListaBarcos(bs); })
      .catch(() => { if (vivo) { setListaBarcos([]); setError("Sin conexión con el servidor."); } });
    return () => { vivo = false; };
  }, [modo, listaBarcos]);

  const entrarConClave = async () => {
    if (cargando) return;
    setCargando(true); setError("");
    try {
      const r = await onClave(pass);
      if (r.error === "clave") { setError("Contraseña incorrecta"); return; }
      if (r.error === "red")   { setError("Sin conexión con el servidor. Revisa tu internet."); return; }
      onLoginOficinista();
    } finally {
      setCargando(false);
    }
  };

  const loginPatron = async () => {
    if (cargando) return;
    if (!barcoId) { setError("Selecciona un barco"); return; }
    setCargando(true); setError("");
    try {
      const r = await onPatron(barcoId, pin);
      if (r.error === "pin") { setError("PIN incorrecto"); return; }
      if (r.error === "red") { setError("Sin conexión con el servidor. Revisa tu internet."); return; }
      onLoginPatron(barcoId);
    } finally {
      setCargando(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", background: C.bg, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ marginBottom: 32, textAlign: "center" }}>
        <div style={{ marginBottom: 12 }}>
          <svg width="64" height="64" viewBox="0 0 48 48">
            <rect x="8" y="14" width="32" height="5" rx="1.5" fill="#f59e0b"/>
            <line x1="13" y1="19" x2="13" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="19" y1="19" x2="19" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="24" y1="19" x2="24" y2="42" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="29" y1="19" x2="29" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="35" y1="19" x2="35" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
            <path d="M4 44 Q12 40 20 44 T36 44 T52 44" fill="none" stroke="#7a99b8" strokeWidth="1.5" opacity="0.6"/>
          </svg>
        </div>
        <div className="cond" style={{ fontSize: 28, fontWeight: 800, color: C.text, letterSpacing: "0.02em" }}>Reparto de Mejillón Fresco</div>
        <div style={{ fontSize: 12, color: C.textDim, letterSpacing: "0.1em", marginTop: 4 }}>ASOCIACIÓN DE PRODUCTORES DE MEJILLÓN</div>
      </div>

      {!modo && (
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", justifyContent: "center" }}>
          {[
            { id: "oficinista", label: "Oficinista", icon: "🗂️", desc: "Gestión de pedidos, flota e informes" },
            { id: "patron",     label: "Socio / Patrón", icon: "⚓", desc: "Consulta tu posición en lista" },
          ].map((m) => (
            <button key={m.id} onClick={() => { setModo(m.id); setError(""); setPass(""); setPin(""); }}
              style={{ background: C.surface, border: `1px solid ${C.border2}`, borderRadius: 16, padding: "28px 36px",
                cursor: "pointer", textAlign: "center", width: 220, transition: "border-color .15s" }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>{m.icon}</div>
              <div className="cond" style={{ fontSize: 18, fontWeight: 700, color: C.text, marginBottom: 6 }}>{m.label}</div>
              <div style={{ fontSize: 12, color: C.textDim }}>{m.desc}</div>
            </button>
          ))}
        </div>
      )}

      {modo === "oficinista" && (
        <Card style={{ width: "100%", maxWidth: 360 }}>
          <div className="cond" style={{ fontSize: 18, fontWeight: 700, color: C.text, marginBottom: 16 }}>🗂️ Acceso Oficinista</div>
          {error && <div style={{ fontSize: 12, color: C.red, background: "#1f0808", borderRadius: 8, padding: "8px 12px", marginBottom: 12 }}>{error}</div>}
          <Label>Contraseña</Label>
          <Input type="password" value={pass} onChange={(e) => setPass(e.target.value)}
            placeholder="••••••" style={{ marginBottom: 16 }}
            onKeyDown={(e) => e.key === "Enter" && entrarConClave()} />
          <div style={{ display: "flex", gap: 8 }}>
            <Btn onClick={entrarConClave} color={C.blue} disabled={cargando} style={{ flex: 1 }}>{cargando ? "Comprobando…" : "Entrar"}</Btn>
            <Btn outline onClick={() => { setModo(null); setError(""); }}>Volver</Btn>
          </div>
        </Card>
      )}

      {modo === "patron" && (
        <Card style={{ width: "100%", maxWidth: 360 }}>
          <div className="cond" style={{ fontSize: 18, fontWeight: 700, color: C.text, marginBottom: 16 }}>⚓ Acceso Socio / Patrón</div>
          {error && <div style={{ fontSize: 12, color: C.red, background: "#1f0808", borderRadius: 8, padding: "8px 12px", marginBottom: 12 }}>{error}</div>}
          <Label>Tu barco</Label>
          <Sel value={barcoId} onChange={(e) => setBarcoId(e.target.value)} style={{ marginBottom: 12 }} disabled={!listaBarcos}>
            <option value="">{listaBarcos ? "Seleccionar barco..." : "Cargando barcos…"}</option>
            {(listaBarcos || []).map((b) => (
              <option key={b.id} value={b.id}>{b.nombre}</option>
            ))}
          </Sel>
          <Label>PIN (4 dígitos)</Label>
          <Input type="password" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value)}
            placeholder="••••" style={{ marginBottom: 8 }}
            onKeyDown={(e) => e.key === "Enter" && loginPatron()} />
          <div style={{ fontSize: 11, color: C.textDim, marginBottom: 16, lineHeight: 1.5 }}>
            Tu PIN de cuatro dígitos. Si no lo tienes o lo has perdido, pídeselo a la oficina.
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Btn onClick={loginPatron} color={C.accent} disabled={cargando} style={{ flex: 1, color: "#000" }}>
              {cargando ? "Comprobando…" : "Entrar"}
            </Btn>
            <Btn outline onClick={() => { setModo(null); setError(""); setPin(""); }}>Volver</Btn>
          </div>
        </Card>
      )}
    </div>
  );
}

/* ── HTML COMPARTIDO PARA IMPRIMIR / IMAGEN ────────────────── */
// Estilos inline de tabla: la imagen (html2canvas) pierde el <style> del <head>
const TD = "padding:8px 10px;border-bottom:1px solid #ddd;vertical-align:middle;";
const TH = "background:#1a3a5c;color:#fff;padding:8px 10px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;";

function buildFilasLista(slots, barcos, cierres, excluidoSet, faltanInfo) {
  const acumIds = new Set(cierres.filter((c) => c.fechaFin && c.cupoAcumulado > c.cupoConsumido).map((c) => c.barcoId));
  return slots.map((s, i) => {
    const b  = barcos.find((x) => x.id === s.barcoId);
    const activeCierre = cierres.find((c) => c.barcoId === s.barcoId && !c.fechaFin);
    const isFull    = activeCierre && b && (activeCierre.bateasCerradas || 0) >= b.numBateas;
    const isPartial = activeCierre && !isFull;
    const excluido  = excluidoSet?.has(s.barcoId);
    const faltan    = faltanInfo?.[s.id] || { reales: 0, posibles: 0 };
    const flags = [
      isFull    ? "CIERRE TOTAL" : "",
      isPartial ? `PARCIAL ${activeCierre.bateasCerradas}/${b?.numBateas}` : "",
      acumIds.has(s.barcoId) ? "ACUMULADO" : "",
      excluido  ? "SIN PRODUCTO" : "",
    ].filter(Boolean).join(" · ");
    const faltanTxt = faltan.posibles !== faltan.reales
      ? `${faltan.reales.toLocaleString()} <small style="color:#888">(${faltan.posibles.toLocaleString()} pos.)</small>`
      : faltan.reales.toLocaleString();
    const bg = excluido ? "background:#efe9f7" : i % 2 === 1 ? "background:#f5f5f5" : "";
    return `
      <tr style="${bg}">
        <td style="${TD}text-align:center;font-weight:700;font-size:15px">${s.posicion}</td>
        <td style="${TD}"><strong>${b?.nombre ?? "—"}</strong>${flags ? `<br><small style="color:#a05a00">${flags}</small>` : ""}</td>
        <td style="${TD}text-align:center">${b?.numBateas ?? ""}</td>
        <td style="${TD}text-align:right;font-weight:700">${faltanTxt}</td>
      </tr>`;
  }).join("");
}

function buildListaHTML(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre, forImage, parte) {
  const filas = buildFilasLista(slots, barcos, cierres, excluidoSet, faltanInfo);
  const titulo = `Lista de Reparto${calidadNombre ? ` — ${calidadNombre}` : ""}`;
  return `<!DOCTYPE html><html lang="es"><head>
    <meta charset="UTF-8">
    <title>${titulo} — ${hoy()}</title>
    <style>
      body { font-family: Arial, sans-serif; font-size: 13px; color: #000; margin: ${forImage ? "0" : "20px"}; ${forImage ? "width:680px;padding:24px;background:#fff;" : ""} }
      h1 { font-size: 18px; margin-bottom: 2px; color:#1a3a5c; }
      p  { font-size: 12px; color: #555; margin: 0 0 16px; }
      table { width: 100%; border-collapse: collapse; }
      th { background: #1a3a5c; color: #fff; padding: 8px 10px; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
      th.r { text-align:right; } th.c { text-align:center; }
      td { padding: 8px 10px; border-bottom: 1px solid #ddd; vertical-align: middle; }
      .leyenda { font-size: 10px; color:#777; margin-top:12px; }
    </style>
  </head><body id="cap">
    <h1>${titulo}</h1>
    <p>Asociación de Productores de Mejillón &nbsp;·&nbsp; ${hoy()} &nbsp;·&nbsp; ${parte ? parte.total : slots.length} posiciones${parte ? ` &nbsp;·&nbsp; <strong>parte ${parte.i} de ${parte.n}</strong>` : ""}</p>
    <table style="width:100%;border-collapse:collapse">
      <thead><tr>
        <th class="c" style="${TH}width:8%;text-align:center">#</th><th style="${TH}width:52%">Barco</th><th class="c" style="${TH}width:15%;text-align:center">Bateas</th><th class="r" style="${TH}width:25%;text-align:right">Bolsas para su turno</th>
      </tr></thead>
      <tbody>${filas}</tbody>
    </table>
    <div class="leyenda">Bolsas para su turno = suma de bolsas que tienen que salir de los barcos por delante. La cifra cuenta barcos activos; (pos.) incluye los marcados sin producto por si se reactivan.</div>
  </body></html>`;
}

function imprimirLista(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre) {
  const html = buildListaHTML(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre, false)
    .replace("</body>", "<script>window.onload=()=>window.print();<\/script></body>");
  const win = window.open("", "_blank", "width=900,height=700");
  if (win) { win.document.write(html); win.document.close(); }
  else alert("El navegador bloqueó la ventana emergente. Permite las ventanas emergentes para este sitio.");
}

// Filas por imagen: WhatsApp reduce las fotos muy altas y la letra queda
// borrosa, así que la lista se reparte en varias imágenes más bajas.
const FILAS_POR_IMAGEN = 20;

async function descargarImagen(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre) {
  // Carga html2canvas desde CDN si no está
  if (!window.html2canvas) {
    await new Promise((res, rej) => {
      const sc = document.createElement("script");
      sc.src = "https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js";
      sc.onload = res; sc.onerror = rej;
      document.head.appendChild(sc);
    });
  }
  // Partes de tamaño parecido (57 filas → 19 + 19 + 19)
  const n = Math.max(1, Math.ceil(slots.length / FILAS_POR_IMAGEN));
  const porParte = Math.ceil(slots.length / n) || 1;
  try {
    for (let i = 0; i < n; i++) {
      const trozo = slots.slice(i * porParte, (i + 1) * porParte);
      const parte = n > 1 ? { i: i + 1, n, total: slots.length } : null;
      const html = buildListaHTML(trozo, barcos, cierres, excluidoSet, faltanInfo, calidadNombre, true, parte);
      const cont = document.createElement("div");
      cont.style.cssText = "position:fixed;left:-9999px;top:0;";
      cont.innerHTML = html.replace(/<!DOCTYPE[\s\S]*?<body id="cap">/, '<div id="cap" style="width:680px;padding:24px;background:#fff;font-family:Arial,sans-serif;font-size:13px;color:#000">').replace("</body></html>", "</div>");
      document.body.appendChild(cont);
      try {
        const canvas = await window.html2canvas(cont.querySelector("#cap"), { scale: 2, backgroundColor: "#fff" });
        const link = document.createElement("a");
        const sufijo = parte ? `_parte${parte.i}de${n}` : "";
        link.download = `lista_reparto_${calidadNombre || ""}_${hoy()}${sufijo}.png`.replace(/\s+/g, "_");
        link.href = canvas.toDataURL("image/png");
        link.click();
      } finally {
        document.body.removeChild(cont);
      }
      // Pausa entre descargas para que el navegador no bloquee las siguientes
      if (i < n - 1) await new Promise((r) => setTimeout(r, 600));
    }
  } catch (e) {
    alert("No se pudo generar la imagen. Usa el botón Imprimir y guarda como PDF.");
  }
}


/* ── TAB LISTA ─────────────────────────────────────────────── */
/* ── LISTA DE UN DÍA PASADO ──────────────────────────────────
   Reconstruye la lista tal como quedó tras el último pedido confirmado con
   fecha <= la elegida, repitiendo ese pedido desde su foto. Solo hay fotos de
   los últimos MAX_FOTOS pedidos de cada calidad, y solo en la oficina. */
function listaEnFecha(fotosPedido, calidadId, fecha, barcosActuales, exclusiones, historial) {
  const fotos = fotosDeCalidad(fotosPedido, calidadId);
  const previas = fotos.filter((f) => (f.fecha || "") <= fecha)
    .sort((a, b) => (a.fecha || "").localeCompare(b.fecha || "") || a.ts - b.ts);
  const f = previas[previas.length - 1];
  if (!f) return null;
  const barcos = f.barcos.map(([id, numBateas]) => {
    const b = barcosActuales.find((x) => x.id === id);
    return { ...(b || { nombre: "(barco dado de baja)" }), id, numBateas, activo: true };
  });
  const r = correrPedido({ slots: desdeFotoSlots(f.slots), cierres: f.cierres, rechazos: f.rechazos },
    desdeFotoAsigs(f.asigs), barcos, calidadId, f.fecha);
  // Exclusiones vigentes en la fecha del pedido, presentadas como "activas"
  const excl = (exclusiones || [])
    .filter((e) => e.calidadId === calidadId && (e.fechaInicio || "") <= f.fecha && (!e.fechaFin || e.fechaFin > f.fecha))
    .map((e) => ({ ...e, fechaFin: null }));
  // Pedidos del historial en el tramo (foto, fecha elegida] que no tienen foto
  const sinFoto = (historial || []).filter((p) => p.id !== f.id && !fotosPedido[p.id] &&
    ((p.fecha || "") > f.fecha || ((p.fecha || "") === f.fecha && (p.ts || 0) > f.ts)) && (p.fecha || "") <= fecha).length;
  const posteriores = fotos.filter((x) => x.ts > f.ts && (x.fecha || "") < f.fecha).length;
  return { foto: f, slots: r.slots, cierres: r.cierres, barcos, exclusiones: excl, sinFoto, registradoTardeDespues: posteriores };
}

function TabLista({ fotosPedido = {}, historial = [], ...props }) {
  const [fechaVer, setFechaVer] = useState("");
  const hayFotos = useMemo(() => fotosDeCalidad(fotosPedido, props.calidadActiva).length > 0, [fotosPedido, props.calidadActiva]);
  const pasada = useMemo(
    () => (fechaVer ? listaEnFecha(fotosPedido, props.calidadActiva, fechaVer, props.barcos, props.exclusiones, historial) : null),
    [fechaVer, fotosPedido, props.calidadActiva, props.barcos, props.exclusiones, historial]
  );
  const primera = useMemo(() => {
    const fs = fotosDeCalidad(fotosPedido, props.calidadActiva).map((f) => f.fecha).sort();
    return fs[0] || "";
  }, [fotosPedido, props.calidadActiva]);

  const selector = hayFotos && (
    <Card style={{ marginBottom: 16, padding: 14 }}>
      <div className="no-print" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, color: C.textMid, fontWeight: 600 }}>📅 Ver la lista de otro día:</span>
        <Input type="date" value={fechaVer} max={hoy()} min={primera || undefined}
          onChange={(e) => setFechaVer(e.target.value >= hoy() ? "" : e.target.value)} style={{ width: 170 }} />
        {fechaVer && <Btn small onClick={() => setFechaVer("")} color={C.blue}>Volver a la lista actual</Btn>}
        <span style={{ fontSize: 11, color: C.textDim }}>Disponible desde {primera} (últimos {MAX_FOTOS} pedidos de esta calidad).</span>
      </div>
    </Card>
  );

  if (!fechaVer) return <>{selector}<ListaReparto {...props} /></>;
  if (!pasada) return (
    <>{selector}
      <Card><div style={{ fontSize: 13, color: C.textMid }}>No hay foto guardada de ningún pedido de esta calidad en o antes del {fechaVer}. Solo se conservan los últimos {MAX_FOTOS} pedidos.</div></Card>
    </>
  );
  const f = pasada.foto;
  return (
    <>{selector}
      <Card style={{ marginBottom: 16, padding: 14, border: `1px solid ${C.orange}` }}>
        <div style={{ fontSize: 13, color: C.text, fontWeight: 700 }}>
          Lista del {fechaVer}: como quedó tras el pedido del {f.fecha}{f.fecha !== fechaVer ? " (último pedido hasta esa fecha)" : ""}. Solo lectura.
        </div>
        <div style={{ fontSize: 11, color: C.textDim, marginTop: 4, lineHeight: 1.5 }}>
          No incluye cambios hechos a mano después de ese pedido (altas, bajas, cambios de bateas, cierres o reordenaciones).
          {pasada.sinFoto > 0 && <span style={{ color: C.red }}> ⚠ Hay {pasada.sinFoto} pedido(s) en ese tramo sin foto guardada: la lista puede no ser exacta.</span>}
          {pasada.registradoTardeDespues > 0 && <span style={{ color: C.orange }}> ⚠ Después de ese pedido se registraron tarde {pasada.registradoTardeDespues} pedido(s) con fecha anterior; no están reflejados en esta lista.</span>}
        </div>
      </Card>
      <ListaReparto {...props} slots={pasada.slots} cierres={pasada.cierres} barcos={pasada.barcos}
        exclusiones={pasada.exclusiones} setSlots={null}
        calidadNombre={`${props.calidadNombre || ""} (lista del ${fechaVer})`.trim()} />
    </>
  );
}

/* soloLectura (vista del socio): sin acciones, sin imprimir y sin datos de cierres
   por toxina ni acumulados de los demás barcos. */
function ListaReparto({ slots, barcos, cierres, calidadNombre, setSlots, exclusiones, calidadActiva, soloLectura = false }) {
  const acumIds = useMemo(
    () => new Set(cierres.filter((c) => c.fechaFin && c.cupoAcumulado > c.cupoConsumido).map((c) => c.barcoId)),
    [cierres]
  );
  const excluidoSet = useMemo(
    () => new Set((exclusiones || []).filter((e) => e.calidadId === calidadActiva && !e.fechaFin).map((e) => e.barcoId)),
    [exclusiones, calidadActiva]
  );

  // Precalcula, para cada slot, las bolsas acumuladas de los que van por delante
  // - reales: solo barcos activos (no excluidos, no cerrados totales)
  // - posibles: incluye también los autoexcluidos (por si se reactivan)
  const faltanInfo = useMemo(() => {
    const info = {};
    let accReales = 0, accPosibles = 0;
    slots.forEach((slot) => {
      info[slot.id] = { reales: accReales, posibles: accPosibles };
      const isFull   = isBoatFullyClosed(cierres, slot.barcoId, barcos);
      const excl     = excluidoSet.has(slot.barcoId);
      const salta    = slot.estado === "saltando_turno";
      const disp     = Math.max(0, getRestante(slot, cierres, barcos));
      if (!isFull && !salta) {
        accPosibles += disp;                    // posibles incluye excluidos
        if (!excl) accReales += disp;           // reales excluye excluidos
      }
    });
    return info;
  }, [slots, cierres, barcos, excluidoSet]);

  const rows = slots.map((slot) => {
    const b = barcos.find((x) => x.id === slot.barcoId);
    const activeCierre = cierres.find((c) => c.barcoId === slot.barcoId && !c.fechaFin);
    const isFull    = activeCierre && b && (activeCierre.bateasCerradas || 0) >= b.numBateas;
    const isPartial = activeCierre && !isFull;
    const hasAcum   = acumIds.has(slot.barcoId);
    const excluido  = excluidoSet.has(slot.barcoId);
    const ef        = getEfectivo(slot, cierres, barcos);
    const bloqueado = !soloLectura && ef <= 0 && !hasAcum && !isFull && !excluido && slot.estado !== "saltando_turno";
    const verCierre = !soloLectura;
    const faltan    = faltanInfo[slot.id] || { reales: 0, posibles: 0 };

    const rescue = bloqueado && setSlots ? () => {
      setSlots((ss) => {
        const arr = ss.map((s) =>
          s.id === slot.id
            ? { ...s, bolsasEntregadas: 0, ajusteBolsas: Math.max(0, s.ajusteBolsas), estado: "en_espera" }
            : s
        );
        const sin = arr.filter((s) => s.id !== slot.id);
        const este = arr.find((s) => s.id === slot.id);
        return recalc([...sin, este]);
      });
    } : null;

    return {
      _key: slot.id,
      pos: <span className="mono cond" style={{ fontSize: 18, fontWeight: 800, color: bloqueado ? C.red : excluido ? C.textDim : C.accentL }}>{slot.posicion}</span>,
      barco: (
        <div>
          <div style={{ fontWeight: 600, color: excluido ? C.textMid : C.text }}>{b?.nombre}</div>
          <div style={{ display: "flex", gap: 6, marginTop: 2, flexWrap: "wrap" }}>
            {verCierre && isFull    && <span style={{ fontSize: 10, color: C.red,    fontWeight: 700 }}>🔒 CIERRE TOTAL</span>}
            {verCierre && isPartial && <span style={{ fontSize: 10, color: C.orange, fontWeight: 700 }}>🔒 PARCIAL ({activeCierre.bateasCerradas}/{b?.numBateas} bat.)</span>}
            {verCierre && hasAcum   && <span style={{ fontSize: 10, color: C.accent, fontWeight: 700 }}>★ ACUMULADO</span>}
            {excluido  && <span style={{ fontSize: 10, color: C.violet, fontWeight: 700 }}>🚫 SIN PRODUCTO</span>}
            {bloqueado && (
              <span style={{ fontSize: 10, color: C.red, fontWeight: 700 }}>
                ⚠ BLOQUEADO{" "}
                {rescue && <button onClick={rescue} style={{ background: C.red, color: "#fff", border: "none", borderRadius: 4, fontSize: 9, padding: "1px 6px", cursor: "pointer", fontWeight: 700 }}>DESBLOQUEAR</button>}
              </span>
            )}
          </div>
        </div>
      ),
      bateas:    <span className="mono" style={{ color: C.textMid }}>{b?.numBateas}</span>,
      faltan: (
        <div style={{ textAlign: "right" }}>
          <div className="mono" style={{ fontSize: 14, fontWeight: 700, color: excluido ? C.textDim : C.text }}>
            {faltan.reales.toLocaleString()}
          </div>
          {faltan.posibles !== faltan.reales && (
            <div className="mono" style={{ fontSize: 10, color: C.violet }}>
              ({faltan.posibles.toLocaleString()} posibles)
            </div>
          )}
        </div>
      ),
      cupo: (
        <div style={{ minWidth: 140 }}>
          <Bar value={slot.bolsasEntregadas} max={Math.max(ef, slot.bolsasEntregadas)}
            color={bloqueado ? C.red : verCierre && isFull ? C.red : verCierre && isPartial ? C.orange : excluido ? C.violet : slot.estado === "cobrando" ? C.accent : C.blue} />
          {slot.ajusteBolsas !== 0 && (
            <div className="mono" style={{ fontSize: 10, marginTop: 3, color: slot.ajusteBolsas > 0 ? C.green : C.red }}>
              {slot.ajusteBolsas > 0 ? "+" : ""}{slot.ajusteBolsas} ajuste
            </div>
          )}
        </div>
      ),
      estado: excluido ? <Badge estado="excluido" /> : <Badge estado={slot.estado} />,
    };
  });

  return (
    <div className="fade-in">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
        <SectionTitle>📋 Lista de Reparto{calidadNombre ? ` — ${calidadNombre}` : ""}</SectionTitle>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span className="mono no-print" style={{ fontSize: 12, color: C.textDim, background: C.navy, padding: "4px 12px", borderRadius: 20, border: `1px solid ${C.border}` }}>
            {slots.length} posiciones
          </span>
          {!soloLectura && <>
          <Btn small onClick={() => imprimirLista(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre)} color={C.navy} outline className="no-print">
            🖨️ Imprimir
          </Btn>
          <Btn small onClick={() => descargarImagen(slots, barcos, cierres, excluidoSet, faltanInfo, calidadNombre)} color={C.green} className="no-print">
            📷 Descargar imagen
          </Btn>
          </>}
        </div>
      </div>
      <DataTable
        cols={[
          { key: "pos",       label: "#",          center: true },
          { key: "barco",     label: "Barco" },
          { key: "bateas",    label: "Bateas",      center: true },
          { key: "faltan",    label: "Bolsas para su turno", right: true },
          { key: "cupo",      label: "Progreso cupo" },
          { key: "estado",    label: "Estado" },
        ]}
        rows={rows}
        empty="Sin barcos en lista"
      />
      <div style={{ fontSize: 11, color: C.textDim, marginTop: 10, lineHeight: 1.5 }}>
        <strong style={{ color: C.textMid }}>Bolsas para su turno:</strong> suma de bolsas que tienen que salir de los barcos por delante antes de que le toque.
        La cifra principal cuenta solo barcos activos; <span style={{ color: C.violet }}>(posibles)</span> incluye los marcados sin producto por si se reactivan.
      </div>
    </div>
  );
}

/* ── TAB PEDIDO ────────────────────────────────────────────── */
function TabPedido({ slots, barcos, cierres, setCierres, setSlots, setHistorial, historial, pedidoActivo, setPedidoActivo,
                     exclusiones, setExclusiones, rechazos, setRechazos, calidadActiva, snapshot, registrarFoto }) {
  const [fecha, setFecha] = useState(hoy());
  const [desc,  setDesc]  = useState("");

  // Pedido registrado con retraso: ya hay turnos posteriores a su fecha
  const retro = useMemo(
    () => esPedidoRetro(fecha, slots, historial),
    [fecha, slots, historial]
  );

  const excluidoSet = useMemo(
    () => new Set(exclusiones.filter((e) => e.calidadId === calidadActiva && !e.fechaFin).map((e) => e.barcoId)),
    [exclusiones, calidadActiva]
  );

  const candidatosBase = useMemo(() =>
    slots
      .filter((s) =>
        s.estado !== "saltando_turno" &&
        !isBoatFullyClosed(cierres, s.barcoId, barcos) &&
        !excluidoSet.has(s.barcoId) &&
        barcos.find((b) => b.id === s.barcoId)?.activo
      )
      .map((s) => {
        const b = barcos.find((x) => x.id === s.barcoId);
        const cupoDisp  = getRestante(s, cierres, barcos);
        const acumPend  = acumuladoPendiente(s.barcoId, cierres);
        const hasAcum   = acumPend > 0;
        const cerradas  = bateasCerradasActivas(cierres, s.barcoId);
        return { slot: s, barco: b, cupoDisp, hasAcum, acumPend, isPartial: cerradas > 0, bateasCerradas: cerradas };
      })
      .filter((c) => c.cupoDisp > 0),
    [slots, cierres, barcos, excluidoSet]
  );

  const iniciar = () => {
    const { slots: cur, changed } = prepararCola(slots, barcos, cierres, fecha);
    if (changed) setSlots(cur);
    setPedidoActivo({
      fecha, desc,
      // Estado previo a "Proponer": foto para poder corregir este pedido con recálculo exacto.
      _antes: { slots, cierres, rechazos, barcos: barcos.map((b) => [b.id, b.numBateas]) },
      asigs: candidatosBase.map((c) => ({
        slotId: c.slot.id, barcoId: c.barco?.id, barcoNombre: c.barco?.nombre,
        posicion: c.slot.posicion, cupoDisp: c.cupoDisp, bolsas: String(c.cupoDisp),
        resultado: "pendiente", hasAcum: c.hasAcum, acumPend: c.acumPend, isPartial: c.isPartial,
        bateasCerradas: c.bateasCerradas, numBateas: c.barco?.numBateas,
      })),
    });
  };

  const upd = (slotId, field, val) =>
    setPedidoActivo((p) => ({ ...p, asigs: p.asigs.map((a) => (a.slotId === slotId ? { ...a, [field]: val } : a)) }));

  const confirmar = () => {
    if (!pedidoActivo) return;
    const retroConfirmado = esPedidoRetro(pedidoActivo.fecha, slots, historial);
    snapshot && snapshot(`Confirmar pedido — ${pedidoActivo.fecha}`);
    const { slots: ns, cierres: nc, rechazos: nuevosRechazos, lineas, rechazados } = aplicarPedidoFresco(
      { slots, cierres, rechazos }, pedidoActivo.asigs,
      { barcos, calidadId: calidadActiva, fecha: pedidoActivo.fecha });

    setSlots(ns); setCierres(nc); setRechazos(nuevosRechazos);
    // Foto solo si nada cambió entre "Proponer" y "Confirmar" (si no, la repetición no sería fiel).
    const antes = pedidoActivo._antes;
    const fotoFiel = !!antes &&
      JSON.stringify(prepararCola(antes.slots, barcos, antes.cierres, pedidoActivo.fecha).slots) === JSON.stringify(slots) &&
      JSON.stringify(antes.cierres) === JSON.stringify(cierres) &&
      JSON.stringify(antes.rechazos) === JSON.stringify(rechazos) &&
      JSON.stringify(antes.barcos) === JSON.stringify(barcos.map((b) => [b.id, b.numBateas]));
    // El pedido se guarda en su sitio por fecha (el historial va de más nuevo a
    // más viejo) y con tsOrden = momento efectivo, para que un pedido tardío
    // cuente en el período que le corresponde (p. ej. cupos de cierres).
    const ahora = Date.now();
    const nuevoPedido = {
      id: uid(), fecha: pedidoActivo.fecha, desc: pedidoActivo.desc, lineas, rechazados,
      ts: ahora,
      tsOrden: retroConfirmado ? new Date(pedidoActivo.fecha + "T12:00:00").getTime() : ahora,
      ...(retroConfirmado ? { registradoTarde: true } : {}),
    };
    if (fotoFiel && registrarFoto) registrarFoto(nuevoPedido.id, {
      calidadId: calidadActiva, ts: ahora, fecha: pedidoActivo.fecha,
      slots: fotoSlots(antes.slots), cierres: antes.cierres, rechazos: antes.rechazos,
      barcos: antes.barcos, asigs: fotoAsigs(pedidoActivo.asigs),
    });
    setHistorial((h) => {
      const arr = [...h];
      const i = arr.findIndex((p) => (p.fecha || "") <= nuevoPedido.fecha);
      if (i === -1) arr.push(nuevoPedido); else arr.splice(i, 0, nuevoPedido);
      return arr;
    });
    setPedidoActivo(null);
  };

  if (!pedidoActivo) {
    return (
      <div className="fade-in" style={{ maxWidth: 420 }}>
        <SectionTitle>📦 Nuevo Pedido</SectionTitle>
        <Card>
          <Label>Fecha del pedido</Label>
          <Input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} style={{ marginBottom: retro ? 10 : 14 }} />
          {retro && (
            <div style={{ background: "#1a2f45", border: `1px solid ${C.accent}55`, borderRadius: 10,
                          padding: "10px 12px", marginBottom: 14, fontSize: 12, color: C.textMid, lineHeight: 1.5 }}>
              <strong style={{ color: C.accentL }}>Pedido con fecha anterior a la última registrada.</strong><br />
              Se registrará como del <span className="mono">{fecha}</span>: cada barco que sirva y agote su turno
              volverá al lugar de la lista que le habría tocado ese día — por delante de los barcos ya servidos
              después — en lugar de ir al final.
            </div>
          )}
          <Label>Descripción <span style={{ color: C.textDim, fontWeight: 400 }}>(opcional)</span></Label>
          <Input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="ej. Mercadona · 2 toneladas" style={{ marginBottom: 20 }} />
          <Btn onClick={iniciar} disabled={!candidatosBase.length} color={C.accent} style={{ width: "100%", color: "#000" }}>
            Ver candidatos ({candidatosBase.length})
          </Btn>
          {excluidoSet.size > 0 && (
            <div style={{ fontSize: 11, color: C.textDim, marginTop: 10, textAlign: "center" }}>
              {excluidoSet.size} barco(s) excluido(s) de esta calidad
            </div>
          )}
        </Card>
      </div>
    );
  }

  const totalAcep = pedidoActivo.asigs.filter((a) => a.resultado === "aceptado").reduce((s, a) => s + (parseInt(a.bolsas) || 0), 0);

  return (
    <div className="fade-in">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-start", justifyContent: "space-between", marginBottom: 16 }}>
        <div>
          <SectionTitle style={{ marginBottom: 4 }}>📦 Pedido — {pedidoActivo.fecha}</SectionTitle>
          {pedidoActivo.desc && <div style={{ fontSize: 13, color: C.textMid }}>{pedidoActivo.desc}</div>}
          {esPedidoRetro(pedidoActivo.fecha, slots, historial) && (
            <div style={{ fontSize: 12, color: C.accentL, marginTop: 4 }}>
              ⏱ Registro tardío — la lista se recolocará con fecha {pedidoActivo.fecha}
            </div>
          )}
        </div>
        <div className="mono" style={{ background: "#1a2f45", border: `1px solid ${C.accent}40`, color: C.accent, padding: "6px 16px", borderRadius: 24, fontSize: 14, fontWeight: 700 }}>
          {totalAcep} bolsas asignadas
        </div>
      </div>
      <div style={{ overflowX: "auto", borderRadius: 12, border: `1px solid ${C.border}`, marginBottom: 16 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 540 }}>
          <thead>
            <tr>
              {["#", "Barco", "Cupo disp.", "Resultado", "Bolsas"].map((h, i) => (
                <th key={i} style={{ background: "#0a1520", color: C.textDim, padding: "10px 14px",
                  textAlign: i >= 2 ? "center" : "left", fontSize: 10, fontWeight: 700,
                  letterSpacing: "0.1em", textTransform: "uppercase",
                  fontFamily: "'Barlow Condensed', sans-serif", borderBottom: `1px solid ${C.border}` }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pedidoActivo.asigs.map((asig, i) => {
              const rowBg = asig.resultado === "aceptado" ? "#0d2b1a" : asig.resultado === "rechazado" ? "#1f1010" : i % 2 === 0 ? C.surface : C.bg;
              return (
                <tr key={asig.slotId} style={{ background: rowBg, borderBottom: `1px solid ${C.border}` }}>
                  <td style={{ padding: "10px 14px" }}>
                    <span className="mono cond" style={{ fontSize: 16, fontWeight: 800, color: C.accentL }}>{asig.posicion}</span>
                  </td>
                  <td style={{ padding: "10px 14px" }}>
                    <div style={{ fontWeight: 600, color: C.text }}>{asig.barcoNombre}</div>
                    <div className="mono" style={{ fontSize: 11, color: C.textDim }}>
                      {asig.hasAcum   && <span style={{ marginLeft: 6, color: C.accent }}>★ acum.</span>}
                      {asig.isPartial && <span style={{ marginLeft: 6, color: C.orange }}>🔒 {asig.bateasCerradas}/{asig.numBateas} bat.</span>}
                    </div>
                  </td>
                  <td style={{ padding: "10px 14px", textAlign: "center" }}>
                    <span className="mono" style={{ fontWeight: 700, color: C.textMid }}>{asig.cupoDisp}</span>
                  </td>
                  <td style={{ padding: "10px 14px", textAlign: "center" }}>
                    <div style={{ display: "flex", gap: 6, justifyContent: "center" }}>
                      {[
                        { r: "aceptado",  label: "✓", col: C.green },
                        { r: "rechazado", label: "✗", col: C.red },
                        { r: "pendiente", label: "—", col: C.textDim },
                      ].map(({ r, label, col }) => (
                        <button key={r} onClick={() => upd(asig.slotId, "resultado", r)}
                          style={{ width: 32, height: 32, borderRadius: 8, border: "none",
                            background: asig.resultado === r ? col : C.navy,
                            color: asig.resultado === r ? "#fff" : C.textDim,
                            cursor: "pointer", fontSize: 14, fontWeight: 700 }}>{label}</button>
                      ))}
                    </div>
                  </td>
                  <td style={{ padding: "10px 14px", textAlign: "center" }}>
                    <input type="number" min="1" step="50" max={asig.cupoDisp} value={asig.bolsas}
                      disabled={asig.resultado !== "aceptado"}
                      onChange={(e) => upd(asig.slotId, "bolsas", e.target.value)}
                      className="mono"
                      style={{ width: 90, background: asig.resultado === "aceptado" ? C.navy : C.bg,
                        border: `1px solid ${asig.resultado === "aceptado" ? C.border2 : C.border}`,
                        color: asig.resultado === "aceptado" ? C.text : C.textDim,
                        padding: "6px 10px", borderRadius: 8, fontSize: 13, textAlign: "right", outline: "none",
                        fontFamily: "'DM Mono', monospace" }} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <Btn outline onClick={() => setPedidoActivo(null)}>Cancelar</Btn>
        <Btn onClick={confirmar} color={C.green}>✓ Confirmar pedido</Btn>
      </div>
    </div>
  );
}

/* ── TAB FLOTA ─────────────────────────────────────────────── */
/* ── MODAL IMPORTAR LISTA (POR CALIDAD) ────────────────────── */
// La lista es propia de CADA calidad. Este modal descarga una plantilla
// Excel con el orden actual de ESTA calidad para editarla y volver a subirla,
// y al confirmar reordena únicamente la lista de la calidad activa.
function ModalImportarLista({ barcos, slots, setSlots, setBarcos, setSlotsTodas, calidadNombre, snapshot, onClose }) {
  const [filas,     setFilas]     = useState(null);
  const [errores,   setErrores]   = useState([]);
  const [warnings,  setWarnings]  = useState([]);
  const [haySaldo,  setHaySaldo]  = useState(false);
  const [hayBateas, setHayBateas] = useState(false);
  const inputRef = useRef(null);

  const norm = (s) => String(s ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const ALIAS_BARCO  = ["barco", "embarcacion", "buque", "nombre"];
  const ALIAS_ORDEN  = ["orden", "posicion", "pos", "n", "no", "numero", "#"];
  const ALIAS_SALDO  = ["saldo", "saldobolsas", "saldodebolsas", "ajuste", "ajustebolsas", "balance"];
  const ALIAS_BATEAS = ["bateas", "batea", "nbateas", "numbateas", "nodebateas", "bat"];
  const parseSaldo = (v) => {
    const n = parseInt(String(v ?? "").replace(/\s/g, "").replace(",", "."), 10);
    return Number.isFinite(n) ? n : 0;
  };
  const parseBateas = (v) => {
    const n = parseFloat(String(v ?? "").replace(",", ".").trim());
    return Number.isFinite(n) ? n : null;
  };
  const nombreDe = (id) => barcos.find((b) => b.id === id)?.nombre ?? "";

  const procesar = (rows) => {
    const nombresBarcos = barcos.map((b) => norm(b.nombre));
    // Localizar cabecera con columna "Barco" (y opcionales "Orden", "Bateas", "Saldo")
    let colBarco = 0, colOrden = -1, colSaldo = -1, colBateas = -1, headerIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      const celdas = (rows[i] || []).map(norm);
      const cb = celdas.findIndex((c) => ALIAS_BARCO.includes(c));
      if (cb >= 0) {
        headerIdx = i; colBarco = cb;
        colOrden  = celdas.findIndex((c) => ALIAS_ORDEN.includes(c));
        colSaldo  = celdas.findIndex((c) => ALIAS_SALDO.includes(c));
        colBateas = celdas.findIndex((c) => ALIAS_BATEAS.includes(c));
        break;
      }
    }
    let dataRows;
    if (headerIdx >= 0) {
      dataRows = rows.slice(headerIdx + 1);
    } else {
      // Sin cabecera reconocible: nombres en la 1ª columna; saltar 1ª fila si no es un barco
      colBarco = 0;
      dataRows = rows;
      const first = norm(rows[0]?.[0] ?? "");
      if (rows.length && !nombresBarcos.includes(first)) dataRows = rows.slice(1);
    }
    const conBateas = colBateas >= 0;
    // Registros {nombre, orden, saldo, bateas}
    let registros = dataRows
      .map((r) => ({
        nombre: String(r[colBarco] ?? "").trim(),
        orden: colOrden >= 0 ? parseInt(String(r[colOrden] ?? "").trim(), 10) : null,
        saldo: colSaldo >= 0 ? parseSaldo(r[colSaldo]) : 0,
        bateas: conBateas ? parseBateas(r[colBateas]) : null,
      }))
      .filter((x) => x.nombre);
    // Si hay columna "Orden" válida en todas las filas, ordenar por ella
    if (colOrden >= 0 && registros.length && registros.every((x) => Number.isFinite(x.orden))) {
      registros = registros.map((r, i) => ({ r, i })).sort((a, b) => a.r.orden - b.r.orden || a.i - b.i).map((x) => x.r);
    }
    const errs = [];
    const warns = [];
    // Sin columna Bateas: los nombres deben existir ya en la flota
    if (!conBateas) {
      registros.forEach((x, i) => {
        if (!barcos.find((b) => norm(b.nombre) === norm(x.nombre))) {
          errs.push(`Fila ${i + 1}: "${x.nombre}" no coincide con ningún barco`);
        }
      });
    }
    // Comprobaciones por barco (ciclos esperados; bateas si vienen en el archivo)
    const clavesBarco = [...new Set(registros.map((x) => norm(x.nombre)))];
    clavesBarco.forEach((nk) => {
      const filasB = registros.filter((x) => norm(x.nombre) === nk);
      const display = filasB[0].nombre;
      let bateas;
      if (conBateas) {
        bateas = filasB.map((x) => x.bateas).find((v) => v != null);
        if (bateas == null || bateas < 0.5) {
          errs.push(`${display}: nº de bateas inválido (mínimo 0.5).`);
          return;
        }
      } else {
        bateas = barcos.find((b) => norm(b.nombre) === nk)?.numBateas;
      }
      if (bateas != null) {
        const expected = getCiclos(bateas);
        if (filasB.length !== expected) {
          warns.push(`${display}: ${bateas} bateas → ${expected} ciclo(s) esperados, ${filasB.length} fila(s) en el archivo`);
        }
      }
    });
    setHaySaldo(colSaldo >= 0);
    setHayBateas(conBateas);
    setErrores(errs);
    setWarnings(warns);
    setFilas(registros);
  };

  const cargar = (file) => {
    const ext = file.name.split(".").pop().toLowerCase();
    const reader = new FileReader();
    reader.onload = (e) => {
      if (ext === "csv") {
        const rows = e.target.result.split("\n").map((l) => l.split(","));
        procesar(rows);
      } else {
        const wb = XLSX.read(new Uint8Array(e.target.result), { type: "array" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
        procesar(rows);
      }
    };
    if (ext === "csv") reader.readAsText(file);
    else reader.readAsArrayBuffer(file);
  };

  // Descarga una plantilla Excel con la flota, el orden y el saldo ACTUALES de
  // esta calidad. Una fila por posición de la rueda (cada barco aparece tantas
  // veces como ciclos tenga). Columnas: Orden, Barco, Bateas, Saldo.
  const descargarPlantilla = () => {
    let filasPlantilla;
    if (slots && slots.length) {
      filasPlantilla = [...slots]
        .sort((a, b) => a.posicion - b.posicion)
        .map((s) => {
          const b = barcos.find((x) => x.id === s.barcoId);
          return { nombre: b?.nombre ?? "", bateas: b?.numBateas ?? "", saldo: s.ajusteBolsas || 0 };
        })
        .filter((x) => x.nombre);
    } else {
      filasPlantilla = barcos.flatMap((b) =>
        Array.from({ length: getCiclos(b.numBateas) }, () => ({ nombre: b.nombre, bateas: b.numBateas, saldo: 0 })));
    }
    const aoa = [["Orden", "Barco", "Bateas", "Saldo"], ...filasPlantilla.map((x, i) => [i + 1, x.nombre, x.bateas, x.saldo])];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Lista");
    const safe = String(calidadNombre || "lista").replace(/\s+/g, "_");
    XLSX.writeFile(wb, `plantilla_lista_${safe}.xlsx`);
  };

  // Reordena los slots de una calidad según el archivo (y fija el saldo si viene).
  const reordenar = (currentSlots, barcosList) => {
    const slotsPorBarco = {};
    barcosList.forEach((b) => {
      slotsPorBarco[b.id] = currentSlots
        .filter((s) => s.barcoId === b.id)
        .sort((a, b2) => a.numeroCiclo - b2.numeroCiclo);
    });
    const cicloIdx = {};
    barcosList.forEach((b) => { cicloIdx[b.id] = 0; });
    const ordenados = [];
    const usados = new Set();
    filas.forEach((fila) => {
      const b = barcosList.find((x) => norm(x.nombre) === norm(fila.nombre));
      if (!b) return;
      const bSlots = slotsPorBarco[b.id] || [];
      const idx = cicloIdx[b.id] || 0;
      if (idx < bSlots.length) {
        // El orden del Excel pasa a ser el punto de partida: se limpia la fecha
        // de último turno para que no contradiga al orden manual.
        const slot = haySaldo ? { ...bSlots[idx], ajusteBolsas: fila.saldo || 0 } : { ...bSlots[idx] };
        delete slot.ultimoTurno;
        ordenados.push(slot);
        usados.add(bSlots[idx].id);
        cicloIdx[b.id] = idx + 1;
      }
    });
    // Conservar al final cualquier slot no cubierto por la importación
    currentSlots.forEach((s) => {
      if (usados.has(s.id)) return;
      const resto = { ...s };
      delete resto.ultimoTurno;
      ordenados.push(resto);
    });
    return recalc(ordenados);
  };

  const confirmar = () => {
    if (!filas || errores.length > 0) return;

    if (hayBateas) {
      // Modo flota: crea/actualiza barcos (global) y reordena la calidad activa
      if (!window.confirm(`El archivo incluye la columna "Bateas": se crearán o actualizarán los barcos de la flota (afecta a TODAS las calidades) y se reordenará la lista de ${calidadNombre || "esta calidad"}. ¿Continuar?`)) return;
      snapshot && snapshot(`Importar flota y lista — ${calidadNombre || ""}`);

      // Bateas por barco (primera no nula del archivo)
      const bateasPorBarco = {};
      filas.forEach((f) => {
        const k = norm(f.nombre);
        if (!(k in bateasPorBarco) && f.bateas != null) bateasPorBarco[k] = f.bateas;
      });
      // Flota nueva: actualizar bateas de los existentes y añadir los nuevos (no borra los que falten)
      const newBarcos = barcos.map((b) => {
        const nb = bateasPorBarco[norm(b.nombre)];
        return nb != null && nb >= 0.5 ? { ...b, numBateas: nb } : b;
      });
      filas.forEach((f) => {
        const k = norm(f.nombre);
        if (!newBarcos.find((b) => norm(b.nombre) === k) && bateasPorBarco[k] != null && bateasPorBarco[k] >= 0.5) {
          newBarcos.push({ id: uid(), nombre: f.nombre.trim(), numBateas: bateasPorBarco[k], activo: true });
        }
      });

      setBarcos(newBarcos);
      // Ajusta los slots de TODAS las calidades a la nueva flota (crea/recorta ciclos)
      setSlotsTodas((qSlots) => reconcileSlots(qSlots, newBarcos));
      // Reordena y fija saldo SOLO en la calidad activa (sobre los slots ya reconciliados)
      setSlots((activeSlots) => reordenar(activeSlots, newBarcos));
    } else {
      // Solo orden (+ saldo) de la calidad activa; los barcos deben existir
      snapshot && snapshot(`Importar lista — ${calidadNombre || ""}`);
      setSlots((currentSlots) => reordenar(currentSlots, barcos));
    }
    onClose();
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 20 }}>
      <Card style={{ maxWidth: 480, width: "100%", boxShadow: "0 24px 64px #000a", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="cond" style={{ fontSize: 20, fontWeight: 800, color: C.text, marginBottom: 4 }}>📂 Importar lista{calidadNombre ? ` — ${calidadNombre}` : ""}</div>
        <div style={{ fontSize: 13, color: C.textMid, marginBottom: 6 }}>
          Solo afecta a la lista de la calidad <strong style={{ color: C.text }}>{calidadNombre || "activa"}</strong>. Cada calidad tiene su propia lista.
        </div>
        <div style={{ fontSize: 13, color: C.textMid, marginBottom: 16 }}>
          1) Descarga la plantilla (trae flota, orden y saldo actuales). 2) En Excel pon un barco por fila, repetido tantas veces como ciclos tenga, y rellena las columnas:
          <span className="mono" style={{ color: C.text }}> Bateas</span> (nº de bateas del barco — crea el barco si no existe),
          <span className="mono" style={{ color: C.text }}> Saldo</span> (bolsas a favor + o en contra − de ese ciclo; el saldo del último pedido va en la primera fila del barco).
          3) Vuelve a subirla. Acepta <span className="mono" style={{ color: C.text }}>.xlsx</span> y <span className="mono" style={{ color: C.text }}>.csv</span>.
          <br /><span style={{ color: C.textDim }}>La columna <span className="mono">Bateas</span> es opcional: sin ella solo se reordena la lista de esta calidad; con ella se crea/actualiza la flota (afecta a todas las calidades).</span>
        </div>
        <input ref={inputRef} type="file" accept=".xlsx,.csv" style={{ display: "none" }}
          onChange={(e) => e.target.files[0] && cargar(e.target.files[0])} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 16 }}>
          <Btn onClick={() => inputRef.current?.click()} color={C.blue}>
            Seleccionar archivo
          </Btn>
          <Btn outline onClick={descargarPlantilla}>⬇ Descargar plantilla</Btn>
        </div>
        {errores.length > 0 && (
          <div style={{ background: "#1f1010", border: `1px solid ${C.red}40`, borderRadius: 8, padding: "10px 14px", marginBottom: 12 }}>
            {errores.map((e, i) => <div key={i} style={{ fontSize: 12, color: C.red }}>{e}</div>)}
          </div>
        )}
        {warnings.length > 0 && (
          <div style={{ background: "#1a1400", border: `1px solid ${C.accent}40`, borderRadius: 8, padding: "10px 14px", marginBottom: 12 }}>
            {warnings.map((w, i) => <div key={i} style={{ fontSize: 12, color: C.accent }}>⚠ {w}</div>)}
          </div>
        )}
        {filas && (
          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 12, color: C.textDim, marginBottom: 8 }}>
              Vista previa — {filas.length} posición(es){hayBateas ? " · con flota" : ""}{haySaldo ? " · con saldo" : ""}
            </div>
            <div style={{ maxHeight: 240, overflowY: "auto", border: `1px solid ${C.border2}`, borderRadius: 8 }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <tbody>
                  {filas.map((fila, i) => (
                    <tr key={i} style={{ borderBottom: `1px solid ${C.border}` }}>
                      <td className="mono" style={{ padding: "6px 12px", fontSize: 12, color: C.textDim, width: 40 }}>#{i + 1}</td>
                      <td style={{ padding: "6px 12px", fontSize: 13, color: C.text }}>{fila.nombre}</td>
                      {hayBateas && (
                        <td className="mono" style={{ padding: "6px 12px", fontSize: 12, textAlign: "right", width: 60, color: C.textMid }}>
                          {fila.bateas != null ? `${fila.bateas} bat` : "—"}
                        </td>
                      )}
                      {haySaldo && (
                        <td className="mono" style={{ padding: "6px 12px", fontSize: 12, textAlign: "right", width: 70,
                          color: fila.saldo > 0 ? C.green : fila.saldo < 0 ? C.red : C.textDim }}>
                          {fila.saldo > 0 ? "+" : ""}{fila.saldo}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <div style={{ display: "flex", gap: 10 }}>
          <Btn onClick={confirmar} color={C.green} disabled={!filas || errores.length > 0} style={{ flex: 1 }}>
            Confirmar orden
          </Btn>
          <Btn outline onClick={onClose}>Cancelar</Btn>
        </div>
      </Card>
    </div>
  );
}

function TabBarcos({ barcos, slots, cierres, calidades, listas, calidadNombre, setBarcos, setSlots, setSlotsTodas, setCierres, snapshot }) {
  const [form,       setForm]       = useState({ nombre: "", numBateas: "" });
  const [show,       setShow]       = useState(false);
  const [err,        setErr]        = useState("");
  const [confirmDel, setConfirmDel] = useState(null);
  const [editing,    setEditing]    = useState(null);
  const [showImport, setShowImport] = useState(false); // { barcoId, newBateas }

  const add = () => {
    const b = parseFloat(form.numBateas);
    if (!form.nombre.trim() || isNaN(b) || b < 0.5) {
      setErr("Completa todos los campos. Mínimo 0.5 bateas."); return;
    }
    const nb = { id: uid(), nombre: form.nombre.trim(), numBateas: b, activo: true };
    snapshot && snapshot(`Añadir barco — ${nb.nombre}`);
    const makeNS = (existingSlots) => {
      const ns = makeSlotsForBarco(nb, existingSlots.length + 1);
      return recalc([...existingSlots, ...ns]);
    };
    setBarcos((x) => [...x, nb]);
    setSlotsTodas(makeNS);
    setForm({ nombre: "", numBateas: "" }); setShow(false); setErr("");
  };

  const aplicarCambioBateas = () => {
    if (!editing) return;
    const nuevasBateas = parseFloat(editing.newBateas);
    if (isNaN(nuevasBateas) || nuevasBateas < 0.5) return;
    const barco = barcos.find((b) => b.id === editing.barcoId);
    if (!barco) return;
    const nuevosCiclos   = getCiclos(nuevasBateas);
    const nuevoCupo      = getCupoCiclo(nuevasBateas);
    const ciclosActuales = getCiclos(barco.numBateas);
    snapshot && snapshot(`Modificar bateas — ${barco.nombre}`);
    setBarcos((bs) => bs.map((b) => b.id === barco.id ? { ...b, numBateas: nuevasBateas, nombre: editing.newNombre?.trim() || barco.nombre } : b));
    setSlotsTodas((currentSlots) => {
      let ns = currentSlots.map((s) => s.barcoId === barco.id ? { ...s, cupoCiclo: nuevoCupo } : s);
      const slotsBarco = currentSlots.filter((s) => s.barcoId === barco.id);
      if (nuevosCiclos > ciclosActuales) {
        const maxPos = Math.max(...ns.map((s) => s.posicion), 0);
        for (let i = ciclosActuales + 1; i <= nuevosCiclos; i++) {
          ns.push({ id: uid(), barcoId: barco.id, numeroCiclo: i,
            cupoCiclo: nuevoCupo, bolsasEntregadas: 0, ajusteBolsas: 0,
            posicion: maxPos + (i - ciclosActuales), estado: "en_espera" });
        }
      } else if (nuevosCiclos < ciclosActuales) {
        const porPos    = slotsBarco.slice().sort((a, b) => b.posicion - a.posicion);
        const aEliminar = new Set(porPos.slice(0, ciclosActuales - nuevosCiclos).map((s) => s.id));
        ns = ns.filter((s) => !aEliminar.has(s.id));
      }
      return recalc(ns);
    });
    setEditing(null);
  };

  const borrar = (barcoId) => {
    const b = barcos.find((x) => x.id === barcoId);
    snapshot && snapshot(`Dar de baja — ${b?.nombre ?? "barco"}`);
    setBarcos((bs) => bs.filter((b) => b.id !== barcoId));
    setSlotsTodas((ss) => recalc(ss.filter((s) => s.barcoId !== barcoId)));
    if (setCierres) setCierres((cs) => cs.filter((c) => c.barcoId !== barcoId));
    setConfirmDel(null);
  };

  const barcoABorrar = confirmDel ? barcos.find((b) => b.id === confirmDel) : null;
  const tieneActividad = confirmDel
    ? slots.some((s) => s.barcoId === confirmDel && s.bolsasEntregadas > 0)
    : false;

  const rows = barcos.map((b) => {
    const bs = slots.filter((s) => s.barcoId === b.id);
    const tieneCierre = cierres?.some((c) => c.barcoId === b.id && !c.fechaFin);
    return {
      _key: b.id,
      barco: (
        <div>
          <div style={{ fontWeight: 600, color: C.text }}>
            {b.nombre}
            {isEspecial(b.numBateas) && <span style={{ marginLeft: 8, fontSize: 11, color: C.violet, background: "#1e1040", padding: "1px 8px", borderRadius: 12, border: `1px solid ${C.violet}40` }}>⚡ especial</span>}
            {tieneCierre && <span style={{ marginLeft: 8, fontSize: 11, color: C.red }}>🔒</span>}
          </div>
        </div>
      ),
      bateas:     <span className="mono">{b.numBateas}</span>,
      ciclos:     <span className="mono">{getCiclos(b.numBateas)}</span>,
      cupoCiclo:  <span className="mono" style={{ color: C.accent }}>{getCupoCiclo(b.numBateas)}</span>,
      posiciones: (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {bs.map((s) => (
            <span key={s.id} className="mono" style={{ fontSize: 13, fontWeight: 700, color: C.blue, background: "#0a1f35", border: `1px solid ${C.blue}40`, padding: "2px 8px", borderRadius: 6 }}>#{s.posicion}</span>
          ))}
        </div>
      ),
      saldo: (calidades && listas) ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {calidades.map((cal) => {
            const slotsCal = (listas[cal.id]?.slots || []).filter((s) => s.barcoId === b.id);
            const total = slotsCal.reduce((a, s) => a + (s.ajusteBolsas || 0), 0);
            const color = total > 0 ? C.green : total < 0 ? C.red : C.textDim;
            return (
              <div key={cal.id} className="mono" style={{ fontSize: 11, color }}>
                {cal.nombre}: {total > 0 ? "+" : ""}{total}
              </div>
            );
          })}
        </div>
      ) : null,
      accion: (
        <div style={{ display: "flex", gap: 6 }}>
          <button onClick={() => setEditing({ barcoId: b.id, newBateas: String(b.numBateas), newNombre: b.nombre })}
            style={{ background: "transparent", border: `1px solid ${C.blue}40`, color: C.blue,
              padding: "4px 10px", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>
            Editar
          </button>
          <button onClick={() => setConfirmDel(b.id)}
            style={{ background: "transparent", border: `1px solid ${C.red}40`, color: C.red,
              padding: "4px 10px", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>
            Dar de baja
          </button>
        </div>
      ),
    };
  });

  return (
    <div className="fade-in">
      {/* Modal edición bateas */}
      {editing && (() => {
        const b = barcos.find((x) => x.id === editing.barcoId);
        const nv = parseFloat(editing.newBateas);
        const ciclosNuevos = !isNaN(nv) && nv >= 0.5 ? getCiclos(nv) : null;
        const cupoNuevo    = !isNaN(nv) && nv >= 0.5 ? getCupoCiclo(nv) : null;
        const ciclosActual = b ? getCiclos(b.numBateas) : null;
        const cambio = ciclosNuevos !== null && ciclosActual !== null
          ? ciclosNuevos - ciclosActual : 0;
        return (
          <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 20 }}>
            <Card style={{ maxWidth: 380, width: "100%", boxShadow: "0 24px 64px #000a" }}>
              <div className="cond" style={{ fontSize: 20, fontWeight: 800, color: C.text, marginBottom: 4 }}>Modificar bateas</div>
              <div style={{ fontSize: 14, color: C.textMid, marginBottom: 16 }}>{b?.nombre}</div>
              <Label>Nombre del barco</Label>
              <Input value={editing.newNombre || ""} onChange={(e) => setEditing((ed) => ({ ...ed, newNombre: e.target.value }))} style={{ marginBottom: 12 }} />
              <Label>Bateas actuales: <span style={{ color: C.accent }}>{b?.numBateas}</span></Label>
              <Input type="number" step="0.5" min="0.5" value={editing.newBateas}
                onChange={(e) => setEditing((ed) => ({ ...ed, newBateas: e.target.value }))}
                placeholder="Nuevo número de bateas" style={{ marginBottom: 12 }} />
              {ciclosNuevos !== null && (
                <div className="mono" style={{ fontSize: 12, background: "#0a1f35", border: `1px solid ${C.blue}30`, borderRadius: 8, padding: "10px 14px", marginBottom: 16 }}>
                  <div style={{ color: C.blue, marginBottom: 4 }}>
                    → {ciclosNuevos} ciclo(s) · {cupoNuevo} bolsas/ciclo
                    {isEspecial(nv) ? " · ⚡ especial" : ""}
                  </div>
                  {cambio > 0 && <div style={{ color: C.green }}>+{cambio} slot(s) añadidos al final de la lista</div>}
                  {cambio < 0 && <div style={{ color: C.accent }}>⚠ {Math.abs(cambio)} slot(s) eliminados (los de mayor posición)</div>}
                  {cambio === 0 && <div style={{ color: C.textDim }}>Mismo número de ciclos, solo cambia el cupo por ciclo</div>}
                </div>
              )}
              <div style={{ display: "flex", gap: 10 }}>
                <Btn onClick={aplicarCambioBateas} color={C.blue} disabled={isNaN(nv) || nv < 0.5} style={{ flex: 1 }}>Aplicar cambio</Btn>
                <Btn outline onClick={() => setEditing(null)}>Cancelar</Btn>
              </div>
            </Card>
          </div>
        );
      })()}
      {confirmDel && barcoABorrar && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 20 }}>
          <Card style={{ maxWidth: 380, width: "100%", boxShadow: "0 24px 64px #000a" }}>
            <div className="cond" style={{ fontSize: 20, fontWeight: 800, color: C.red, marginBottom: 8 }}>⚠ Dar de baja barco</div>
            <div style={{ fontSize: 14, color: C.text, marginBottom: 12 }}>
              <strong>{barcoABorrar.nombre}</strong>
            </div>
            {tieneActividad && (
              <div style={{ fontSize: 12, color: C.accent, background: "#1a1400", border: `1px solid ${C.accent}40`, borderRadius: 8, padding: "8px 12px", marginBottom: 12 }}>
                ⚠ Este barco tiene ciclos con bolsas entregadas. El historial de pedidos se conservará.
              </div>
            )}
            <div style={{ fontSize: 13, color: C.textMid, marginBottom: 20 }}>
              Se eliminará de la lista y de la flota. Sus pedidos en el historial quedarán registrados.
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <Btn onClick={() => borrar(confirmDel)} color={C.red} style={{ flex: 1 }}>Confirmar baja</Btn>
              <Btn outline onClick={() => setConfirmDel(null)}>Cancelar</Btn>
            </div>
          </Card>
        </div>
      )}

      {showImport && <ModalImportarLista barcos={barcos} slots={slots} setSlots={setSlots} setBarcos={setBarcos} setSlotsTodas={setSlotsTodas} calidadNombre={calidadNombre} snapshot={snapshot} onClose={() => setShowImport(false)} />}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
        <SectionTitle>🚢 Flota</SectionTitle>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn outline onClick={() => setShowImport(true)}>📂 Importar lista{calidadNombre ? ` — ${calidadNombre}` : ""}</Btn>
          <Btn onClick={() => setShow(!show)} color={C.blue}>+ Añadir barco</Btn>
        </div>
      </div>
      {show && (
        <Card style={{ maxWidth: 400, marginBottom: 20 }}>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 14 }}>Nuevo barco</div>
          {err && <div style={{ fontSize: 12, color: C.red, background: "#1f1010", border: `1px solid ${C.red}40`, borderRadius: 8, padding: "8px 12px", marginBottom: 10 }}>{err}</div>}
          <Label>Nombre</Label>
          <Input value={form.nombre} onChange={(e) => setForm((f) => ({ ...f, nombre: e.target.value }))} placeholder="Nombre del barco" style={{ marginBottom: 10 }} />
          <Label>Número de bateas</Label>
          <Input type="number" step="0.5" min="0.5" value={form.numBateas} onChange={(e) => setForm((f) => ({ ...f, numBateas: e.target.value }))} placeholder="ej. 4 o 3.5" style={{ marginBottom: 8 }} />
          {form.numBateas && !isNaN(parseFloat(form.numBateas)) && (() => {
            const b = parseFloat(form.numBateas);
            return <div className="mono" style={{ fontSize: 11, color: C.blue, background: "#0a1f35", border: `1px solid ${C.blue}30`, borderRadius: 8, padding: "8px 12px", marginBottom: 14 }}>
              → {getCiclos(b)} ciclo(s) · {getCupoCiclo(b)} bolsas/ciclo{isEspecial(b) ? ` · ⚡ especial (salta turno)` : ""}
            </div>;
          })()}
          <div style={{ display: "flex", gap: 8 }}>
            <Btn onClick={add} color={C.green} style={{ flex: 1 }}>Añadir</Btn>
            <Btn outline onClick={() => { setShow(false); setErr(""); }}>Cancelar</Btn>
          </div>
        </Card>
      )}
      <DataTable
        cols={[
          { key: "barco",      label: "Barco" },
          { key: "bateas",     label: "Bateas",     center: true },
          { key: "ciclos",     label: "Ciclos",     center: true },
          { key: "cupoCiclo",  label: "Cupo/ciclo", center: true },
          { key: "posiciones", label: "Pos. en lista" },
          { key: "saldo",     label: "Saldo bolsas" },
          { key: "accion",     label: "",           center: true },
        ]}
        rows={rows}
      />
    </div>
  );
}

/* ── TAB CIERRES ───────────────────────────────────────────── */
function CloseModal({ cierre, barco, barcos, cierres, listas, calidades, onConfirm, onCancel }) {
  const [fecha,     setFecha]     = useState(hoy());
  const [override,  setOverride]  = useState({});   // corrección manual opcional, por calidad

  // Cálculo INDEPENDIENTE por calidad, con el historial de cada una.
  const calcs = useMemo(
    () => calidades.map((q) => ({ q, calc: calcularCupoAcumulado(cierre, fecha, cierres, barcos, listas[q.id]?.historial ?? []) })),
    [cierre, fecha, cierres, barcos, listas, calidades]
  );
  const finales = calcs.map(({ q, calc }) => ({
    q, calc, cupo: (override[q.id] ?? "") !== "" ? (parseInt(override[q.id]) || 0) : calc.cupo,
  }));
  const total    = finales.reduce((s, f) => s + f.cupo, 0);
  const cerradas = cierre?.bateasCerradas || 0;
  const bateasAbiertas = calcs[0]?.calc.bateasAbiertas ?? 0;

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 20 }}>
      <div style={{ background: C.surface, border: `1px solid ${C.border2}`, borderRadius: 16, padding: 28, maxWidth: 520, width: "100%", maxHeight: "90vh", overflowY: "auto", boxShadow: "0 24px 64px #000a" }}>
        <div className="cond" style={{ fontSize: 20, fontWeight: 800, color: C.text, marginBottom: 4 }}>Reabrir batea</div>
        <div style={{ fontSize: 14, color: C.textMid, marginBottom: 16 }}>{barco?.nombre} · {cerradas}/{barco?.numBateas} bat. cerradas · desde {cierre?.fechaInicio}</div>

        <Label>Fecha de reapertura</Label>
        <Input type="date" value={fecha} onChange={(e) => { setFecha(e.target.value); setOverride({}); }} style={{ marginBottom: 16 }} />

        <div style={{ background: "#0a1f10", border: `1px solid ${C.green}40`, borderRadius: 10, padding: 16, marginBottom: 14 }}>
          <div style={{ fontSize: 11, color: C.textDim, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
            Cupo acumulado por calidad
          </div>
          <div style={{ fontSize: 11, color: C.textDim, marginBottom: 12, lineHeight: 1.5 }}>
            (bolsas servidas en la calidad del {cierre?.fechaInicio} al {fecha} ÷ <span className="mono">{bateasAbiertas}</span> bat. abiertas) × <span className="mono">{cerradas}</span> bat. cerradas.
            Bateas abiertas: barcos activos, también los sin producto, menos las cerradas en el período.
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr auto auto 90px", gap: "8px 10px", alignItems: "center", fontSize: 12 }}>
            <div style={{ color: C.textDim, fontSize: 10, textTransform: "uppercase" }}>Calidad</div>
            <div style={{ color: C.textDim, fontSize: 10, textTransform: "uppercase", textAlign: "right" }}>Bolsas</div>
            <div style={{ color: C.textDim, fontSize: 10, textTransform: "uppercase", textAlign: "right" }}>Calculado</div>
            <div style={{ color: C.textDim, fontSize: 10, textTransform: "uppercase" }}>Corrección</div>
            {finales.map(({ q, calc }) => (
              <Fragment key={q.id}>
                <div style={{ fontWeight: 600, color: C.text }}>{q.nombre}</div>
                <div className="mono" style={{ textAlign: "right", color: C.textMid }}>{calc.totalBolsas}</div>
                <div className="mono" style={{ textAlign: "right", fontWeight: 700, color: C.green }}>{calc.cupo}</div>
                <Input type="number" min="0" value={override[q.id] ?? ""} placeholder={String(calc.cupo)}
                  onChange={(e) => setOverride((o) => ({ ...o, [q.id]: e.target.value }))} style={{ padding: "4px 8px" }} />
              </Fragment>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", gap: 10 }}>
          <Btn onClick={() => onConfirm(Object.fromEntries(finales.map((f) => [f.q.id, f.cupo])), fecha)} color={C.green} style={{ flex: 1 }}>
            Confirmar — {total} bolsas en total
          </Btn>
          <Btn outline onClick={onCancel}>Cancelar</Btn>
        </div>
      </div>
    </div>
  );
}

function TabCierres({ barcos, cierres, setCierres, listas, calidades, snapshot }) {
  const [form,    setForm]    = useState({ barcoId: "", fecha: hoy(), bateasCerradas: "" });
  const [show,    setShow]    = useState(false);
  const [closing, setClosing] = useState(null);
  const active     = cierres.filter((c) => !c.fechaFin);
  const hist       = cierres.filter((c) =>  c.fechaFin);
  // Barcos disponibles: los que aún tienen bateas sin cerrar
  const available  = barcos.filter((b) => {
    if (!b.activo) return false;
    const cerradas = bateasCerradasActivas(cierres, b.id);
    return cerradas < b.numBateas;
  });
  const selBarco   = barcos.find((b) => b.id === form.barcoId);
  const yaCerradas = selBarco ? bateasCerradasActivas(cierres, selBarco.id) : 0;
  const disponibles = selBarco ? selBarco.numBateas - yaCerradas : 0;
  // Opciones de bateas en pasos de 0.5, limitadas a las que quedan abiertas
  const bateaOpts  = selBarco
    ? Array.from({ length: Math.round(disponibles / 0.5) }, (_, i) => Math.round((i + 1) * 5) / 10)
    : [];
  const abrir = () => {
    if (!form.barcoId || !form.bateasCerradas) return;
    snapshot && snapshot("Abrir cierre");
    setCierres((cs) => [...cs, { id: uid(), barcoId: form.barcoId, fechaInicio: form.fecha, fechaFin: null, cupoAcumulado: 0, cupoConsumido: 0, bateasCerradas: parseFloat(form.bateasCerradas), createdTs: Date.now() }]);
    setForm({ barcoId: "", fecha: hoy(), bateasCerradas: "" }); setShow(false);
  };
  const cerrar = (id, cupos, fecha) => {
    snapshot && snapshot("Reabrir batea");
    const porCalidad = Object.fromEntries(Object.entries(cupos).map(([q, n]) => [q, { acumulado: parseInt(n) || 0, consumido: 0 }]));
    setCierres((cs) => cs.map((c) => c.id === id ? { ...c, fechaFin: fecha, cupoAcumulado: 0, cupoConsumido: 0, porCalidad } : c));
    setClosing(null);
  };
  const cierreToClose = closing ? cierres.find((c) => c.id === closing) : null;
  return (
    <div className="fade-in">
      {cierreToClose && (
        <CloseModal cierre={cierreToClose} barco={barcos.find((b) => b.id === cierreToClose.barcoId)}
          barcos={barcos} cierres={cierres} listas={listas} calidades={calidades}
          onConfirm={(cupos, fecha) => cerrar(closing, cupos, fecha)} onCancel={() => setClosing(null)} />
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
        <SectionTitle>🔒 Cierres Administrativos</SectionTitle>
        <Btn onClick={() => setShow(!show)} color={C.red}>+ Nuevo cierre</Btn>
      </div>
      {show && (
        <Card style={{ maxWidth: 380, marginBottom: 20, borderColor: `${C.red}40` }}>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.red, marginBottom: 14 }}>Cierre por toxina / Veda</div>
          <Label>Barco afectado</Label>
          <Sel value={form.barcoId} onChange={(e) => setForm((f) => ({ ...f, barcoId: e.target.value, bateasCerradas: "" }))} style={{ marginBottom: 10 }}>
            <option value="">Seleccionar barco...</option>
            {available.map((b) => {
              const yc = bateasCerradasActivas(cierres, b.id);
              return <option key={b.id} value={b.id}>{b.nombre} ({b.numBateas} bat.{yc > 0 ? ` · ${yc} ya cerradas` : ""})</option>;
            })}
          </Sel>
          {selBarco && (
            <>
              {yaCerradas > 0 && (
                <div style={{ fontSize: 11, color: C.orange, background: "#1a1400", border: `1px solid ${C.orange}40`, borderRadius: 8, padding: "8px 12px", marginBottom: 10 }}>
                  Este barco ya tiene {yaCerradas} batea(s) cerrada(s) en otro polígono. Quedan {disponibles} disponibles.
                </div>
              )}
              <Label>Bateas a cerrar ahora (quedan {disponibles} abiertas)</Label>
              <Sel value={form.bateasCerradas} onChange={(e) => setForm((f) => ({ ...f, bateasCerradas: e.target.value }))} style={{ marginBottom: 10 }}>
                <option value="">Seleccionar número...</option>
                {bateaOpts.map((v) => {
                  const totalTrasCierre = yaCerradas + v;
                  return (
                    <option key={v} value={v}>
                      {v} batea{v !== 1 ? "s" : ""} — {totalTrasCierre >= selBarco.numBateas ? "cierre total" : `${selBarco.numBateas - totalTrasCierre} quedarían abiertas`}
                    </option>
                  );
                })}
              </Sel>
            </>
          )}
          <Label>Fecha de inicio</Label>
          <Input type="date" value={form.fecha} onChange={(e) => setForm((f) => ({ ...f, fecha: e.target.value }))} style={{ marginBottom: 14 }} />
          <div style={{ display: "flex", gap: 8 }}>
            <Btn onClick={abrir} color={C.red} disabled={!form.barcoId || !form.bateasCerradas} style={{ flex: 1 }}>Abrir cierre</Btn>
            <Btn outline onClick={() => setShow(false)}>Cancelar</Btn>
          </div>
        </Card>
      )}
      {active.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: C.red, letterSpacing: "0.1em", textTransform: "uppercase", marginBottom: 10 }}>Activos</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {active.map((c) => {
              const b = barcos.find((x) => x.id === c.barcoId);
              const isFull   = (c.bateasCerradas || 0) >= (b?.numBateas || 0);
              const abiertas = b ? b.numBateas - (c.bateasCerradas || 0) : 0;
              return (
                <div key={c.id} style={{ background: "#1a0a0a", border: `1px solid ${isFull ? C.red : C.orange}40`, borderRadius: 12, padding: "14px 18px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <div style={{ fontWeight: 600, color: C.text }}>{b?.nombre}</div>
                    <div style={{ fontSize: 12, color: C.textDim, marginTop: 2 }}>
                      Desde {c.fechaInicio} · <span style={{ color: isFull ? C.red : C.orange, fontWeight: 600 }}>
                        {c.bateasCerradas}/{b?.numBateas} bat. cerradas
                        {isFull ? " — Excluido de propuestas" : ` — ${abiertas} bat. activas (cupo reducido)`}
                      </span>
                    </div>
                  </div>
                  <Btn small onClick={() => setClosing(c.id)} color={C.green}>Reabrir</Btn>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {hist.length > 0 && (
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, color: C.textDim, letterSpacing: "0.1em", textTransform: "uppercase", marginBottom: 10 }}>Histórico</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {hist.map((c) => {
              const b = barcos.find((x) => x.id === c.barcoId);
              const filas = c.porCalidad
                ? calidades.map((q) => ({ nombre: q.nombre, ...vistaCierres([c], q.id)[0] }))
                : [{ nombre: null, ...c }];
              return (
                <Card key={c.id} style={{ padding: "14px 18px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 8 }}>
                    <div>
                      <span style={{ fontWeight: 600, color: C.text }}>{b?.nombre}</span>
                      <span className="mono" style={{ marginLeft: 10, fontSize: 11, color: C.textDim }}>{c.bateasCerradas}/{b?.numBateas} bat.</span>
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: C.textDim }}>{c.fechaInicio} → {c.fechaFin}</span>
                  </div>
                  {filas.map((f) => {
                    const rest = f.cupoAcumulado - f.cupoConsumido;
                    return (
                      <div key={f.nombre || "total"} style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: C.textMid, marginBottom: 4 }}>
                          {f.nombre && <strong style={{ color: C.text, marginRight: 8 }}>{f.nombre}</strong>}
                          Cupo acumulado: <span className="mono" style={{ fontWeight: 700, color: C.text }}>{f.cupoAcumulado}</span> bolsas
                          {f.acumuladoBorradoPorRechazo
                            ? <span style={{ marginLeft: 10, color: C.red }}>✗ Borrado por 3 rechazos</span>
                            : rest > 0 ? <span style={{ marginLeft: 10, color: C.accent }}>({rest} pendientes)</span>
                            : <span style={{ marginLeft: 10, color: C.green }}>✓ Agotado</span>}
                        </div>
                        {f.cupoAcumulado > 0 && <Bar value={f.cupoConsumido} max={f.cupoAcumulado} color={C.accent} />}
                      </div>
                    );
                  })}
                </Card>
              );
            })}
          </div>
        </div>
      )}
      {active.length === 0 && hist.length === 0 && (
        <div style={{ textAlign: "center", padding: "60px 0", color: C.textDim }}>
          <svg width="48" height="48" viewBox="0 0 48 48" style={{ marginBottom: 8 }}>
            <rect x="8" y="14" width="32" height="5" rx="1.5" fill="#f59e0b" opacity="0.4"/>
            <line x1="13" y1="19" x2="13" y2="40" stroke="#3b82f6" strokeWidth="1.6" opacity="0.4"/>
            <line x1="19" y1="19" x2="19" y2="44" stroke="#3b82f6" strokeWidth="1.6" opacity="0.4"/>
            <line x1="24" y1="19" x2="24" y2="42" stroke="#3b82f6" strokeWidth="1.6" opacity="0.4"/>
            <line x1="29" y1="19" x2="29" y2="44" stroke="#3b82f6" strokeWidth="1.6" opacity="0.4"/>
            <line x1="35" y1="19" x2="35" y2="40" stroke="#3b82f6" strokeWidth="1.6" opacity="0.4"/>
            <path d="M4 44 Q12 40 20 44 T36 44 T52 44" fill="none" stroke="#7a99b8" strokeWidth="1.5" opacity="0.3"/>
          </svg>
          <div>Sin cierres registrados</div>
        </div>
      )}
    </div>
  );
}

/* ── TAB EXCLUSIONES (sin producto / sin calidad) ──────────── */
function TabExclusiones({ barcos, exclusiones, setExclusiones, calidades, calidadActiva, snapshot }) {
  const [barcoId, setBarcoId] = useState("");
  const calNombre = calidades.find((c) => c.id === calidadActiva)?.nombre ?? "";

  const activas = exclusiones.filter((e) => e.calidadId === calidadActiva && !e.fechaFin);
  const activasBIds = new Set(activas.map((e) => e.barcoId));
  const disponibles = barcos.filter((b) => b.activo && !activasBIds.has(b.id));

  const excluir = () => {
    if (!barcoId) return;
    snapshot && snapshot("Excluir barco (sin producto)");
    setExclusiones((es) => [...es, { id: uid(), barcoId, calidadId: calidadActiva, fechaInicio: hoy(), fechaFin: null }]);
    setBarcoId("");
  };
  const reactivar = (id) => {
    snapshot && snapshot("Marcar barco operativo");
    setExclusiones((es) => es.map((e) => e.id === id ? { ...e, fechaFin: hoy() } : e));
  };

  return (
    <div className="fade-in">
      <SectionTitle>🚫 Exclusiones — {calNombre}</SectionTitle>
      <div style={{ fontSize: 13, color: C.textMid, marginBottom: 16, maxWidth: 600 }}>
        Marca un barco como sin producto o sin esta calidad. No aparecerá en las propuestas de <strong style={{ color: C.text }}>{calNombre}</strong>, pero su posición en la lista sigue avanzando con normalidad y no acumula cupo.
      </div>

      <Card style={{ maxWidth: 420, marginBottom: 20 }}>
        <Label>Excluir barco de {calNombre}</Label>
        <div style={{ display: "flex", gap: 8 }}>
          <Sel value={barcoId} onChange={(e) => setBarcoId(e.target.value)} style={{ flex: 1 }}>
            <option value="">Seleccionar barco...</option>
            {disponibles.map((b) => <option key={b.id} value={b.id}>{b.nombre}</option>)}
          </Sel>
          <Btn onClick={excluir} color={C.orange} disabled={!barcoId}>Excluir</Btn>
        </div>
      </Card>

      {activas.length > 0 ? (
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, color: C.orange, letterSpacing: "0.1em", textTransform: "uppercase", marginBottom: 10 }}>
            Excluidos de {calNombre}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {activas.map((e) => {
              const b = barcos.find((x) => x.id === e.barcoId);
              return (
                <div key={e.id} style={{ background: "#1a1400", border: `1px solid ${C.orange}40`, borderRadius: 12, padding: "12px 18px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <div>
                    <div style={{ fontWeight: 600, color: C.text }}>{b?.nombre}</div>
                    <div style={{ fontSize: 12, color: C.textDim, marginTop: 2 }}>Sin producto desde {e.fechaInicio}</div>
                  </div>
                  <Btn small onClick={() => reactivar(e.id)} color={C.green}>Marcar operativo</Btn>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div style={{ textAlign: "center", padding: "40px 0", color: C.textDim }}>
          <div style={{ fontSize: 36, marginBottom: 8 }}>✓</div>
          <div>Todos los barcos operativos en {calNombre}</div>
        </div>
      )}
    </div>
  );
}

/* ── TAB HISTORIAL ─────────────────────────────────────────── */
function ModalCorreccionFresco({ pedido, lineaIdx, barcos, exactoPosible, nPost, onConfirm, onCancel }) {
  const linea = pedido.lineas[lineaIdx];
  const yaSirvieron = new Set(pedido.lineas.map((l) => l.barcoId || l.barcoNombre));
  const opciones = barcos.filter((b) => b.activo && !yaSirvieron.has(b.id) && !yaSirvieron.has(b.nombre))
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
  const [barcoId, setBarcoId] = useState("");
  const [motivo, setMotivo] = useState("");
  const [autor, setAutor] = useState("");
  const valido = barcoId && motivo.trim() && autor.trim();
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000a", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50, padding: 16 }}>
      <Card style={{ maxWidth: 480, width: "100%", maxHeight: "90vh", overflowY: "auto" }}>
        <div className="cond" style={{ fontSize: 20, fontWeight: 800, color: C.orange, marginBottom: 6 }}>✎ Corregir pedido</div>
        <div style={{ fontSize: 13, color: C.textMid, marginBottom: 16 }}>
          Pedido {pedido.fecha}{pedido.desc ? ` · ${pedido.desc}` : ""} — registrado a <strong style={{ color: C.text }}>{linea.barcoNombre}</strong> · {linea.bolsas} bolsas
        </div>
        <Label>Barco que realmente sirvió</Label>
        <Sel value={barcoId} onChange={(e) => setBarcoId(e.target.value)} style={{ marginBottom: 12 }}>
          <option value="">Seleccionar barco...</option>
          {opciones.map((b) => <option key={b.id} value={b.id}>{b.nombre}</option>)}
        </Sel>
        <Label>Motivo de la corrección</Label>
        <Input value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Ej.: se anotó el barco de al lado" style={{ marginBottom: 12 }} />
        <Label>Corregido por</Label>
        <Input value={autor} onChange={(e) => setAutor(e.target.value)} placeholder="Nombre de quien corrige" style={{ marginBottom: 12 }} />
        <div style={{ fontSize: 12, color: C.textDim, marginBottom: 16 }}>
          {exactoPosible
            ? <>Recálculo <strong style={{ color: C.green }}>exacto</strong>: se rehace la lista desde este pedido{nPost > 0 ? `, repitiendo los ${nPost} pedido(s) posteriores de esta calidad con sus mismas decisiones` : ""}. Se ajustan posiciones, cupos, acumulados y rechazos.</>
            : <><strong style={{ color: C.orange }}>Solo se corrige el registro</strong>: este pedido no tiene foto guardada (anterior a esta función o fuera de los últimos {MAX_FOTOS}). La lista no se toca; revisa a mano la posición y el cupo de los dos barcos.</>}
          {" "}La corrección queda registrada y se puede deshacer con "Deshacer".
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <Btn onClick={() => onConfirm({ barcoId, motivo, autor })} color={C.orange} disabled={!valido} style={{ flex: 1 }}>Confirmar corrección</Btn>
          <Btn outline onClick={onCancel}>Cancelar</Btn>
        </div>
      </Card>
    </div>
  );
}

function TabHistorial({ historial, calidadNombre, setHistorial, snapshot, barcos = [], fotosPedido = {}, calidadActiva, bloqueado, onCorregir }) {
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [vista, setVista] = useState("pedidos"); // "pedidos" | "barcos" | "correcciones"
  const [corrigiendo, setCorrigiendo] = useState(null); // { pedidoId, lineaIdx }

  const filtrado = useMemo(() => {
    return historial.filter((p) => {
      if (desde && p.fecha < desde) return false;
      if (hasta && p.fecha > hasta) return false;
      return true;
    });
  }, [historial, desde, hasta]);

  // Por barco: bolsas totales y detalle de sus pedidos (un pedido cuenta una vez
  // aunque sirvan varios ciclos del mismo barco).
  const resumenPorBarco = useMemo(() => {
    const mapa = {};
    filtrado.forEach((p) => {
      p.lineas.forEach((l) => {
        const d = mapa[l.barcoNombre] || (mapa[l.barcoNombre] = { bolsas: 0, normales: 0, rechazos: 0, barcoId: l.barcoId, porPedido: new Map() });
        d.bolsas += l.bolsas;
        d.normales += l.bolsas - (l.bolsasAcumulado || 0);
        if (!d.barcoId && l.barcoId) d.barcoId = l.barcoId;
        const e = d.porPedido.get(p.id) || { id: p.id, fecha: p.fecha, desc: p.desc, ts: p.ts || 0, bolsas: 0, tarde: !!p.registradoTarde, corregido: false };
        e.bolsas += l.bolsas;
        if ((l.correcciones || []).length) e.corregido = true;
        d.porPedido.set(p.id, e);
      });
      // Rechazos del socio en este pedido (registro permanente, ver aplicarPedidoFresco).
      (p.rechazados || []).forEach((r) => {
        const d = mapa[r.barcoNombre] || (mapa[r.barcoNombre] = { bolsas: 0, normales: 0, rechazos: 0, barcoId: r.barcoId, porPedido: new Map() });
        d.rechazos += 1;
        if (!d.barcoId && r.barcoId) d.barcoId = r.barcoId;
        const e = d.porPedido.get(p.id) || { id: p.id, fecha: p.fecha, desc: p.desc, ts: p.ts || 0, bolsas: 0, tarde: !!p.registradoTarde, corregido: false };
        e.rechazos = (e.rechazos || 0) + 1;
        if (r.acumuladoBorrado) e.acumuladoBorrado = true;
        d.porPedido.set(p.id, e);
      });
    });
    return Object.entries(mapa)
      .map(([nombre, d]) => {
        const lista = [...d.porPedido.values()].sort((a, b) => (b.fecha || "").localeCompare(a.fecha || "") || b.ts - a.ts);
        // Vueltas = bolsas normales ÷ (bateas × 300). Vale también para los de 0,5–1 batea:
        // cobran el doble por ciclo pero saltan un turno, así que de media son bateas × 300 por vuelta.
        const b = barcos.find((x) => x.id === d.barcoId) || barcos.find((x) => x.nombre === nombre);
        const cupoVuelta = b && b.numBateas > 0 ? b.numBateas * 300 : 0;
        const vueltas = cupoVuelta ? d.normales / cupoVuelta : null;
        // Nº pedidos = pedidos en los que sirvió; los que solo rechazó van aparte, en Rechazos.
        const pedidos = lista.filter((e) => e.bolsas > 0).length;
        return [nombre, { bolsas: d.bolsas, pedidos, lista, vueltas, rechazos: d.rechazos }];
      })
      .sort((a, b) => b[1].bolsas - a[1].bolsas);
  }, [filtrado, barcos]);
  const [barcoAbierto, setBarcoAbierto] = useState(null);
  const fmtVueltas = (v) => (v == null ? "—" : v.toLocaleString("es-ES", { minimumFractionDigits: 1, maximumFractionDigits: 1 }));

  const exportarExcel = () => {
    const wb = XLSX.utils.book_new();
    // Hoja 1: detalle de pedidos
    const detalleData = [["Fecha", "Descripción", "Barco", "Bolsas", "Corregido", "Barco original", "Motivo", "Corregido por", "Fecha corrección"]];
    filtrado.forEach((p) => p.lineas.forEach((l) => {
      const cs = l.correcciones || []; const ult = cs[cs.length - 1];
      detalleData.push([p.fecha, p.desc || "", l.barcoNombre, l.bolsas, cs.length ? "Sí" : "", cs.length ? cs[0].deBarco : "", ult?.motivo || "", ult?.autor || "", ult?.fecha || ""]);
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detalleData), "Historial");
    if (correccionesFiltradas.length) {
      const corr = [["Fecha corrección", "Fecha pedido", "Barco registrado", "Barco correcto", "Bolsas", "Motivo", "Corregido por", "Recálculo"]];
      correccionesFiltradas.forEach(({ pedido, c }) => corr.push([c.fecha, pedido.fecha, c.deBarco, c.aBarco, c.bolsas, c.motivo, c.autor, c.metodo]));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(corr), "Correcciones");
    }
    if (rechazosFiltrados.length) {
      const rech = [["Fecha pedido", "Descripción", "Barco", "Posición", "Bolsas ofrecidas", "Acumulado pendiente", "Rechazos seguidos", "Acumulado borrado"]];
      rechazosFiltrados.forEach(({ pedido, r }) => rech.push([pedido.fecha, pedido.desc || "", r.barcoNombre, r.posicion ?? "", r.cupoOfrecido ?? "",
        r.acumuladoPendiente || 0, r.rechazosSeguidos ?? "", r.acumuladoBorrado ? "Sí" : ""]));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rech), "Rechazos");
    }
    // Hoja 2: resumen por barco
    const resumenData = [["Barco", "Total bolsas", "Nº pedidos", "Vueltas", "Rechazos"]];
    resumenPorBarco.forEach(([nombre, d]) => resumenData.push([nombre, d.bolsas, d.pedidos, d.vueltas == null ? "" : Math.round(d.vueltas * 10) / 10, d.rechazos]));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumenData), "Por barco");
    const sufijo = desde || hasta ? `_${desde || "inicio"}_${hasta || "hoy"}` : "";
    XLSX.writeFile(wb, `reparto_mejillon${sufijo}.xlsx`);
  };

  const correccionesFiltradas = useMemo(
    () => filtrado.flatMap((pedido) => pedido.lineas.flatMap((l) => (l.correcciones || []).map((c) => ({ pedido, c }))))
      .sort((a, b) => b.c.ts - a.c.ts),
    [filtrado]
  );

  const rechazosFiltrados = useMemo(
    () => filtrado.flatMap((pedido) => (pedido.rechazados || []).map((r) => ({ pedido, r }))),
    [filtrado]
  );

  const totalBolsas = filtrado.reduce((s, p) => s + p.lineas.reduce((ss, l) => ss + l.bolsas, 0), 0);

  const borrarHistorial = () => {
    if (!window.confirm(
      `¿Borrar TODO el historial de ${calidadNombre || "esta calidad"} (${historial.length} pedido${historial.length !== 1 ? "s" : ""})?\n\n` +
      `Solo afecta a esta calidad. Podrás revertirlo con "Deshacer" mientras no cierres la app.`
    )) return;
    snapshot && snapshot(`Borrar historial — ${calidadNombre || ""}`);
    setHistorial([]);
  };

  if (historial.length === 0) {
    return (
      <div style={{ textAlign: "center", padding: "60px 0", color: C.textDim }}>
        <div style={{ fontSize: 40, marginBottom: 8 }}>📋</div>
        <div>Sin pedidos confirmados aún</div>
      </div>
    );
  }

  return (
    <div className="fade-in">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-start", justifyContent: "space-between", marginBottom: 16 }}>
        <SectionTitle>📜 Historial{calidadNombre ? ` — ${calidadNombre}` : ""}</SectionTitle>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn small onClick={exportarExcel} color={C.green}>⬇ Excel</Btn>
          <Btn small onClick={borrarHistorial} color={C.red}>🗑 Borrar historial</Btn>
        </div>
      </div>

      {/* Filtros */}
      <Card style={{ marginBottom: 16, padding: "14px 18px" }}>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div style={{ flex: 1, minWidth: 140 }}>
            <Label>Desde</Label>
            <Input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} />
          </div>
          <div style={{ flex: 1, minWidth: 140 }}>
            <Label>Hasta</Label>
            <Input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} />
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {["pedidos", "barcos", "rechazos", "correcciones"].map((v) => (
              <button key={v} onClick={() => setVista(v)} style={{
                padding: "8px 14px", borderRadius: 8, border: "none", cursor: "pointer",
                fontSize: 12, fontWeight: 700, fontFamily: "'Barlow', sans-serif",
                background: vista === v ? C.blue : C.navy, color: vista === v ? "#fff" : C.textMid,
              }}>
                {v === "pedidos" ? "Por pedido" : v === "barcos" ? "Por barco" : v === "rechazos" ? `Rechazos (${rechazosFiltrados.length})` : `Correcciones (${correccionesFiltradas.length})`}
              </button>
            ))}
          </div>
          {(desde || hasta) && (
            <Btn small outline onClick={() => { setDesde(""); setHasta(""); }}>✕ Limpiar</Btn>
          )}
        </div>
        <div className="mono" style={{ fontSize: 11, color: C.textDim, marginTop: 10 }}>
          {filtrado.length} pedido{filtrado.length !== 1 ? "s" : ""} · {totalBolsas.toLocaleString()} bolsas totales
          {(desde || hasta) && ` · filtrado de ${historial.length} total`}
        </div>
      </Card>

      {/* Vista por pedido */}
      {vista === "pedidos" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {filtrado.length === 0 && (
            <div style={{ textAlign: "center", padding: 40, color: C.textDim }}>Sin pedidos en el periodo seleccionado</div>
          )}
          {filtrado.map((p) => {
            const total = p.lineas.reduce((s, l) => s + l.bolsas, 0);
            return (
              <Card key={p.id}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                  <div>
                    <span className="cond" style={{ fontSize: 18, fontWeight: 700, color: C.text }}>{p.fecha}</span>
                    {p.desc && <span style={{ marginLeft: 10, fontSize: 13, color: C.textMid }}>{p.desc}</span>}
                    {p.registradoTarde && (
                      <span className="mono" title="Registrado después del día del pedido; la lista se recolocó con esta fecha"
                        style={{ marginLeft: 10, fontSize: 10, color: C.accentL, border: `1px solid ${C.accent}55`,
                                 borderRadius: 20, padding: "2px 8px" }}>⏱ registro tardío</span>
                    )}
                  </div>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: C.accent, background: "#1a2f00", border: `1px solid ${C.accent}40`, padding: "3px 12px", borderRadius: 20 }}>
                    {total} bolsas · {p.lineas.length} barco{p.lineas.length !== 1 ? "s" : ""}
                  </span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {p.lineas.map((l, i) => {
                    const cs = l.correcciones || [];
                    return (
                      <div key={i} style={{ padding: "6px 12px", borderRadius: 8, background: cs.length ? "#201505" : "#0a2010", border: cs.length ? `1px solid ${C.orange}50` : "1px solid transparent", fontSize: 13 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <span style={{ color: C.text }}>
                            {l.barcoNombre}
                            {cs.length > 0 && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: C.orange, border: `1px solid ${C.orange}`, borderRadius: 10, padding: "1px 7px" }}>✎ CORREGIDO</span>}
                          </span>
                          <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                            <span className="mono" style={{ color: C.green, fontWeight: 700 }}>{l.bolsas} bolsas</span>
                            {onCorregir && (
                              <button disabled={bloqueado} onClick={() => setCorrigiendo({ pedidoId: p.id, lineaIdx: i })}
                                title={bloqueado ? "Termina o cancela el pedido en curso para corregir" : "Corregir el barco de esta línea"}
                                style={{ background: "transparent", border: `1px solid ${C.border2}`, color: C.orange, borderRadius: 6, padding: "2px 8px", fontSize: 11, cursor: bloqueado ? "not-allowed" : "pointer", opacity: bloqueado ? 0.4 : 1 }}>✎ Corregir</button>
                            )}
                          </span>
                        </div>
                        {cs.map((c, k) => (
                          <div key={k} style={{ fontSize: 11, color: C.textMid, marginTop: 4 }}>
                            {c.fecha} · <span style={{ textDecoration: "line-through" }}>{c.deBarco}</span> → {c.aBarco} · «{c.motivo}» · por {c.autor} · {c.metodo === "exacto" ? "lista recalculada" : "solo registro"}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  {(p.rechazados || []).map((r, i) => (
                    <div key={`r${i}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 12px", borderRadius: 8, background: "#1f1010", fontSize: 13 }}>
                      <span style={{ color: C.textMid }}>{r.barcoNombre}</span>
                      <span className="mono" style={{ color: C.red, fontWeight: 700, fontSize: 12 }}>
                        ✗ rechaza{r.acumuladoBorrado ? " · acumulado borrado" : r.rechazosSeguidos ? ` · ${r.rechazosSeguidos}/3 con acumulado` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Vista de rechazos */}
      {vista === "rechazos" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {rechazosFiltrados.length === 0 && <div style={{ textAlign: "center", padding: 40, color: C.textDim }}>Sin rechazos registrados en el periodo seleccionado</div>}
          {rechazosFiltrados.map(({ pedido, r }, i) => (
            <Card key={i} style={{ padding: "12px 16px", borderColor: `${C.red}60` }}>
              <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 13 }}>
                <span style={{ color: C.text }}>
                  <strong>{r.barcoNombre}</strong>
                  <span style={{ color: C.textDim, fontSize: 11 }}> · pedido {pedido.fecha}{pedido.desc ? ` · ${pedido.desc}` : ""}</span>
                </span>
                <span className="mono" style={{ fontSize: 11, color: C.textDim }}>
                  {r.posicion != null ? `pos. ${r.posicion} · ` : ""}{r.cupoOfrecido ? `${r.cupoOfrecido} bolsas ofrecidas` : ""}
                </span>
              </div>
              {(r.acumuladoPendiente > 0) && (
                <div style={{ fontSize: 12, color: r.acumuladoBorrado ? C.red : C.textMid, marginTop: 4 }}>
                  Con {r.acumuladoPendiente} bolsas de acumulado pendiente · {r.acumuladoBorrado ? "3.er rechazo seguido: acumulado borrado" : `${r.rechazosSeguidos}/3 rechazos seguidos`}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* Vista de correcciones */}
      {vista === "correcciones" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {correccionesFiltradas.length === 0 && <div style={{ textAlign: "center", padding: 40, color: C.textDim }}>Sin correcciones en el periodo seleccionado</div>}
          {correccionesFiltradas.map(({ pedido, c }, i) => (
            <Card key={i} style={{ padding: "12px 16px", borderColor: `${C.orange}60` }}>
              <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 13 }}>
                <span style={{ color: C.text }}>
                  <span style={{ textDecoration: "line-through", color: C.textMid }}>{c.deBarco}</span> → <strong>{c.aBarco}</strong>
                  <span style={{ color: C.textDim, fontSize: 11 }}> · {c.bolsas} bolsas · pedido {pedido.fecha}</span>
                </span>
                <span className="mono" style={{ fontSize: 11, color: C.textDim }}>{c.fecha} · {c.autor}</span>
              </div>
              <div style={{ fontSize: 12, color: C.textMid, marginTop: 4 }}>«{c.motivo}» · {c.metodo === "exacto" ? "lista recalculada" : "solo registro (lista sin tocar)"}</div>
            </Card>
          ))}
        </div>
      )}

      {corrigiendo && (() => {
        const pedido = historial.find((x) => x.id === corrigiendo.pedidoId);
        if (!pedido) return null;
        const linea = pedido.lineas[corrigiendo.lineaIdx];
        const orden = fotosDeCalidad(fotosPedido, calidadActiva);
        const k = orden.findIndex((f) => f.id === pedido.id);
        const exactoPosible = !!linea?.slotId && k >= 0;
        return (
          <ModalCorreccionFresco pedido={pedido} lineaIdx={corrigiendo.lineaIdx} barcos={barcos}
            exactoPosible={exactoPosible} nPost={k >= 0 ? orden.length - 1 - k : 0}
            onCancel={() => setCorrigiendo(null)}
            onConfirm={(datos) => { onCorregir(corrigiendo.pedidoId, corrigiendo.lineaIdx, datos); setCorrigiendo(null); }} />
        );
      })()}

      {/* Vista por barco */}
      {vista === "barcos" && (
        <div style={{ overflowX: "auto", borderRadius: 12, border: `1px solid ${C.border}` }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {["Barco", "Total bolsas", "Nº pedidos", "Media/pedido", "Vueltas", "Rechazos"].map((h) => (
                  <th key={h} style={{ background: "#0a1520", color: C.textDim, padding: "10px 16px", textAlign: h === "Barco" ? "left" : "right",
                    fontSize: 10, fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase",
                    fontFamily: "'Barlow Condensed', sans-serif", borderBottom: `1px solid ${C.border}` }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {resumenPorBarco.length === 0 && (
                <tr><td colSpan={6} style={{ padding: 40, textAlign: "center", color: C.textDim }}>Sin datos</td></tr>
              )}
              {resumenPorBarco.map(([nombre, d], i) => {
                const abierto = barcoAbierto === nombre;
                return (
                  <Fragment key={nombre}>
                    <tr onClick={() => setBarcoAbierto(abierto ? null : nombre)} title={abierto ? "Ocultar pedidos" : "Ver pedidos de este barco"}
                      style={{ background: abierto ? C.navy : i % 2 === 0 ? C.surface : C.bg, borderBottom: `1px solid ${C.border}`, cursor: "pointer" }}>
                      <td style={{ padding: "10px 16px", fontWeight: 600, color: C.text }}>
                        <span style={{ display: "inline-block", width: 14, color: C.accent }}>{abierto ? "▾" : "▸"}</span>{nombre}
                      </td>
                      <td className="mono" style={{ padding: "10px 16px", textAlign: "right", color: C.accent, fontWeight: 700 }}>{d.bolsas}</td>
                      <td className="mono" style={{ padding: "10px 16px", textAlign: "right", color: C.textMid }}>{d.pedidos}</td>
                      <td className="mono" style={{ padding: "10px 16px", textAlign: "right", color: C.textDim }}>{d.pedidos ? Math.round(d.bolsas / d.pedidos) : "—"}</td>
                      <td className="mono" title="Bolsas normales (sin acumulado de cierres) ÷ (bateas × 300), en el periodo filtrado"
                        style={{ padding: "10px 16px", textAlign: "right", color: C.accent, fontWeight: 700 }}>{fmtVueltas(d.vueltas)}</td>
                      <td className="mono" title="Pedidos rechazados por el socio en el periodo filtrado (solo los marcados ✗)"
                        style={{ padding: "10px 16px", textAlign: "right", color: d.rechazos ? C.red : C.textDim, fontWeight: d.rechazos ? 700 : 400 }}>{d.rechazos}</td>
                    </tr>
                    {abierto && (
                      <tr style={{ background: C.bg, borderBottom: `1px solid ${C.border}` }}>
                        <td colSpan={6} style={{ padding: "8px 16px 14px 34px" }}>
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            {d.lista.map((e) => (
                              <div key={e.id} style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", padding: "6px 12px", borderRadius: 8, background: e.corregido ? "#201505" : e.bolsas === 0 ? "#1f1010" : "#0a2010", fontSize: 13 }}>
                                <span style={{ color: C.text }}>
                                  <span className="mono" style={{ fontWeight: 700 }}>{e.fecha}</span>
                                  {e.desc && <span style={{ marginLeft: 10, color: C.textMid }}>{e.desc}</span>}
                                  {e.tarde && <span style={{ marginLeft: 8, fontSize: 10, color: C.accentL }} title="Registrado después del día del pedido">⏱</span>}
                                  {e.corregido && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: C.orange }} title="Este pedido tiene una corrección">✎</span>}
                                </span>
                                <span className="mono" style={{ display: "flex", gap: 10 }}>
                                  {e.bolsas > 0 && <span style={{ color: C.green, fontWeight: 700 }}>{e.bolsas} bolsas</span>}
                                  {e.rechazos > 0 && <span style={{ color: C.red, fontWeight: 700 }}>✗ rechaza{e.acumuladoBorrado ? " · acumulado borrado" : ""}</span>}
                                </span>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ── TAB VISTA BARCO ───────────────────────────────────────── */
// CAMBIO 4: bolsas que tienen que salir antes de que toque
function TabVistaBarco({ barcos, slots, cierres, fixedBarcoId, exclusiones, calidadActiva, historial = [], rechazos = {} }) {
  const [bid, setBid] = useState(fixedBarcoId || "");
  const barco      = barcos.find((b) => b.id === bid);
  const bSlots     = slots.filter((s) => s.barcoId === bid);
  const cierre     = cierres.find((c) => c.barcoId === bid && !c.fechaFin);
  const acumCierre = cierres.find((c) => c.barcoId === bid && c.fechaFin && c.cupoAcumulado > c.cupoConsumido);
  const totalActivos = slots.filter((s) => s.estado !== "saltando_turno").length;

  const excluidoSet = new Set((exclusiones || []).filter((e) => e.calidadId === calidadActiva && !e.fechaFin).map((e) => e.barcoId));

  // Devuelve { reales, posibles } de bolsas que tienen que salir antes
  const bolsasAntesDe = (mySlot) => {
    let reales = 0, posibles = 0;
    slots
      .filter((s) => s.posicion < mySlot.posicion && s.estado !== "saltando_turno" && !isBoatFullyClosed(cierres, s.barcoId, barcos))
      .forEach((s) => {
        const disp = Math.max(0, getRestante(s, cierres, barcos));
        posibles += disp;
        if (!excluidoSet.has(s.barcoId)) reales += disp;
      });
    return { reales, posibles };
  };

  return (
    <div className="fade-in">
      <SectionTitle>👤 Mi Posición</SectionTitle>
      {!fixedBarcoId && (
        <Card style={{ marginBottom: 20 }}>
          <Label>Selecciona tu barco</Label>
          <Sel value={bid} onChange={(e) => setBid(e.target.value)}>
            <option value="">— Selecciona un barco —</option>
            {barcos.filter((b) => b.activo).map((b) => (
              <option key={b.id} value={b.id}>{b.nombre}</option>
            ))}
          </Sel>
        </Card>
      )}
      {!barco && (
        <div style={{ textAlign: "center", padding: "60px 0", color: C.textDim }}>
          <div style={{ fontSize: 48, marginBottom: 8 }}>🚢</div>
          <div style={{ fontSize: 15 }}>Selecciona tu barco para ver tu posición</div>
        </div>
      )}
      {barco && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ background: "linear-gradient(135deg, #1a3a5c 0%, #0f1f35 100%)", border: `1px solid ${C.border2}`, borderRadius: 16, padding: 24 }}>
            <div className="cond" style={{ fontSize: 28, fontWeight: 800, color: "#fff" }}>{barco.nombre}</div>
            <div className="mono" style={{ fontSize: 12, color: C.textMid, marginTop: 4 }}>
              {barco.numBateas} bateas · {getCiclos(barco.numBateas)} ciclo(s) · {getCupoCiclo(barco.numBateas)} bolsas/ciclo
            </div>
            {isEspecial(barco.numBateas) && (
              <div style={{ marginTop: 8, fontSize: 12, color: C.violet, background: "#1e1040", border: `1px solid ${C.violet}40`, display: "inline-block", padding: "3px 12px", borderRadius: 20 }}>
                ⚡ Régimen especial ({getCupoCiclo(barco.numBateas)} bolsas + salta turno)
              </div>
            )}
            {cierre && (
              <div style={{ marginTop: 10, fontSize: 12, color: C.red, background: "#1a0505", border: `1px solid ${C.red}50`, display: "inline-block", padding: "5px 14px", borderRadius: 20, fontWeight: 700 }}>
                🔒 {cierre.bateasCerradas}/{barco.numBateas} bateas en cierre desde {cierre.fechaInicio}
              </div>
            )}
          </div>
          {acumCierre && (
            <div style={{ background: "#1a1400", border: `2px solid ${C.accent}60`, borderRadius: 14, padding: 18 }}>
              <div style={{ fontWeight: 700, color: C.accent, marginBottom: 6 }}>★ Cupo compensatorio activo</div>
              <div style={{ fontSize: 13, color: C.textMid, marginBottom: 10 }}>
                Tienes <strong style={{ color: C.accentL }}>{acumCierre.cupoAcumulado - acumCierre.cupoConsumido}</strong> bolsas acumuladas pendientes
              </div>
              <Bar value={acumCierre.cupoConsumido} max={acumCierre.cupoAcumulado} color={C.accent} />
            </div>
          )}
          {bSlots.map((slot) => {
            const ef   = getEfectivo(slot, cierres, barcos);
            const rest = getRestante(slot, cierres, barcos);
            const pct  = ef > 0 ? Math.min(100, (slot.bolsasEntregadas / ef) * 100) : 0;
            const ahead = slots.filter((s) => s.posicion < slot.posicion && s.estado !== "saltando_turno").length;
            const bolsasAntes = bolsasAntesDe(slot);
            return (
              <Card key={slot.id} style={{ padding: 24, borderColor: slot.estado === "cobrando" ? `${C.accent}60` : C.border }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20 }}>
                  <div>
                    <div className="cond mono" style={{ fontSize: 60, fontWeight: 800, color: C.accentL, lineHeight: 1 }}>#{slot.posicion}</div>
                    <div style={{ fontSize: 13, color: C.textMid, marginTop: 4 }}>
                      {ahead === 0
                        ? <span style={{ color: C.green, fontWeight: 700 }}>¡Eres el siguiente!</span>
                        : `${ahead} barco(s) por delante`}
                    </div>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <Badge estado={slot.estado} />
                    <div className="mono" style={{ fontSize: 11, color: C.textDim, marginTop: 8 }}>Ciclo {slot.numeroCiclo}/{getCiclos(barco.numBateas)}</div>
                  </div>
                </div>
                {ahead > 0 && (
                  <div style={{ background: "#0a1f35", border: `1px solid ${C.blue}30`, borderRadius: 10, padding: "12px 16px", marginBottom: 14 }}>
                    <div style={{ fontSize: 11, color: C.textDim, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 4 }}>
                      Bolsas que tienen que salir antes de que te toque
                    </div>
                    <div className="mono" style={{ fontSize: 28, fontWeight: 800, color: C.blue }}>
                      {bolsasAntes.reales.toLocaleString()}
                      <span style={{ fontSize: 14, fontWeight: 400, color: C.textMid, marginLeft: 6 }}>bolsas</span>
                    </div>
                    {bolsasAntes.posibles !== bolsasAntes.reales && (
                      <div style={{ fontSize: 12, color: C.violet, marginTop: 4 }}>
                        Hasta <span className="mono" style={{ fontWeight: 700 }}>{bolsasAntes.posibles.toLocaleString()}</span> si se reactivan los barcos sin producto
                      </div>
                    )}
                  </div>
                )}
                <div style={{ background: C.navy, borderRadius: 12, padding: 16, marginBottom: slot.ajusteBolsas !== 0 ? 10 : 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: C.textMid, marginBottom: 8 }}>
                    <span>Cupo del ciclo</span>
                    <span className="mono" style={{ fontWeight: 700, color: C.text }}>{slot.bolsasEntregadas} / {ef} bolsas</span>
                  </div>
                  <div style={{ background: C.border, borderRadius: 6, height: 12, overflow: "hidden", marginBottom: 6 }}>
                    <div style={{ width: `${pct}%`, height: "100%", background: `linear-gradient(90deg, ${C.blue}, ${C.accent})`, borderRadius: 6, transition: "width .5s ease" }} />
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: C.textDim }}>
                    <span className="mono">{Math.round(pct)}% completado</span>
                    <span className="mono">Restante: <strong style={{ color: C.text }}>{rest}</strong> bolsas</span>
                  </div>
                </div>
                {slot.ajusteBolsas !== 0 && (
                  <div style={{ fontSize: 12, borderRadius: 8, padding: "8px 12px",
                    background: slot.ajusteBolsas > 0 ? "#0a1f0a" : "#1f0808",
                    border: `1px solid ${slot.ajusteBolsas > 0 ? C.green : C.red}40`,
                    color: slot.ajusteBolsas > 0 ? C.green : C.red }}>
                    Ajuste de ciclo anterior: <strong className="mono">{slot.ajusteBolsas > 0 ? "+" : ""}{slot.ajusteBolsas} bolsas</strong>
                  </div>
                )}
                {slot.estado === "saltando_turno" && (
                  <div style={{ fontSize: 12, borderRadius: 8, padding: "8px 12px", marginTop: 8, background: "#1e1040", border: `1px solid ${C.violet}40`, color: C.violet }}>
                    ⏭ Esta posición salta la próxima rotación (compensación por cupo doble anterior)
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
      {barco && <MisRechazos historial={historial} barcoId={bid} cuenta={rechazos[`${calidadActiva}:${bid}`] || 0}
        conAcumulado={acumuladoPendiente(bid, cierres) > 0} />}
    </div>
  );
}

// Rechazos de ESTE barco en la calidad activa (registro permanente del historial).
function MisRechazos({ historial, barcoId, cuenta, conAcumulado }) {
  const mios = historial.flatMap((p) => (p.rechazados || [])
    .filter((r) => r.barcoId === barcoId).map((r) => ({ p, r })));
  return (
    <Card style={{ marginTop: 20 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10 }}>
        <span className="cond" style={{ fontSize: 18, fontWeight: 700, color: C.text }}>✗ Mis rechazos</span>
        <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: mios.length ? C.red : C.textDim }}>{mios.length}</span>
      </div>
      {conAcumulado && (
        <div style={{ fontSize: 12, color: cuenta ? C.red : C.textMid, marginBottom: 10 }}>
          Tienes acumulado pendiente: llevas <strong className="mono">{cuenta}/3</strong> rechazos seguidos. Al 3.º se pierde el acumulado.
        </div>
      )}
      {mios.length === 0
        ? <div style={{ fontSize: 13, color: C.textDim }}>Sin rechazos registrados en esta calidad.</div>
        : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {mios.map(({ p, r }, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "6px 12px", borderRadius: 8, background: "#1f1010", fontSize: 13 }}>
                <span style={{ color: C.text }}>
                  <span className="mono" style={{ fontWeight: 700 }}>{p.fecha}</span>
                  {p.desc && <span style={{ marginLeft: 10, color: C.textMid }}>{p.desc}</span>}
                </span>
                <span className="mono" style={{ fontSize: 12, color: C.red, fontWeight: 700 }}>
                  {r.cupoOfrecido ? `${r.cupoOfrecido} bolsas ofrecidas` : "rechazado"}
                  {r.acumuladoBorrado ? " · acumulado borrado" : r.rechazosSeguidos ? ` · ${r.rechazosSeguidos}/3` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
    </Card>
  );
}

/* ── TAB CONFIGURACIÓN ─────────────────────────────────────── */
function TabConfiguracion({ barcos, setBarcos, calidades, addCalidad, deleteCalidad, listas, exportarBackup, importarBackup }) {
  const [actualPass, setActualPass] = useState("");
  const [newPass,    setNewPass]    = useState("");
  const [confirmPass,setConfirmPass]= useState("");
  const [passMsg,    setPassMsg]    = useState("");
  const [guardandoPass, setGuardandoPass] = useState(false);
  // Los PIN no se descargan nunca: la casilla arranca vacía y solo sirve para
  // fijar uno nuevo. `sinPin` avisa de cuántos barcos siguen sin PIN propio.
  const [pins,    setPins]    = useState({});
  const [pinMsg,  setPinMsg]  = useState({});
  const [sinPin,  setSinPin]  = useState(null);

  useEffect(() => {
    let vivo = true;
    contarBarcosSinPin().then((n) => { if (vivo) setSinPin(n); }).catch(() => {});
    return () => { vivo = false; };
  }, [barcos]);

  const savePass = async () => {
    if (newPass.length < 6) { setPassMsg("Mínimo 6 caracteres"); return; }
    if (newPass !== confirmPass) { setPassMsg("Las contraseñas no coinciden"); return; }
    setGuardandoPass(true); setPassMsg("Guardando…");
    try {
      const ok = await cambiarPass(actualPass, "oficinista", newPass);
      if (ok) {
        setActualPass(""); setNewPass(""); setConfirmPass("");
        setPassMsg("✓ Contraseña actualizada");
        setTimeout(() => setPassMsg(""), 3000);
      } else {
        setPassMsg("✗ La contraseña actual no es correcta");
      }
    } catch (e) {
      setPassMsg(e?.message?.includes("6 caracteres") ? "✗ Mínimo 6 caracteres" : "✗ La contraseña actual no es correcta");
    } finally {
      setGuardandoPass(false);
    }
  };

  /* Clave común de socios: sin ella, ningún patrón puede entrar. La fija el
     oficinista y se reparte a los 36 barcos. */
  const savePin = async (barcoId) => {
    const pin = pins[barcoId] || "";
    if (!/^\d{4}$/.test(pin)) { setPinMsg((m) => ({ ...m, [barcoId]: "4 dígitos" })); return; }
    setPinMsg((m) => ({ ...m, [barcoId]: "…" }));
    try {
      if (await cambiarPinBarco(barcoId, pin)) {
        setPins((x) => ({ ...x, [barcoId]: "" }));
        setPinMsg((m) => ({ ...m, [barcoId]: "✓" }));
        setBarcos((bs) => bs.map((b) => (b.id === barcoId ? { ...b, tienePin: true } : b)));
        contarBarcosSinPin().then(setSinPin).catch(() => {});
        setTimeout(() => setPinMsg((m) => ({ ...m, [barcoId]: "" })), 2500);
      } else {
        setPinMsg((m) => ({ ...m, [barcoId]: "✗" }));
      }
    } catch (_) {
      setPinMsg((m) => ({ ...m, [barcoId]: "sin conexión" }));
    }
  };

  return (
    <div className="fade-in">
      <SectionTitle>⚙️ Configuración</SectionTitle>
      <div style={{ display: "grid", gap: 20, gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))" }}>
        {/* Contraseña oficinista */}
        <Card>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 14 }}>🔑 Contraseña Oficinista</div>
          <Label>Contraseña actual</Label>
          <Input type="password" value={actualPass} onChange={(e) => setActualPass(e.target.value)} placeholder="Contraseña actual" style={{ marginBottom: 10 }} />
          <Label>Nueva contraseña</Label>
          <Input type="password" value={newPass} onChange={(e) => setNewPass(e.target.value)} placeholder="Nueva contraseña" style={{ marginBottom: 10 }} />
          <Label>Confirmar</Label>
          <Input type="password" value={confirmPass} onChange={(e) => setConfirmPass(e.target.value)} placeholder="Repetir contraseña" style={{ marginBottom: 14 }}
            onKeyDown={(e) => e.key === "Enter" && savePass()} />
          {passMsg && <div style={{ fontSize: 12, marginBottom: 10, color: passMsg.startsWith("✓") ? C.green : C.red }}>{passMsg}</div>}
          <Btn onClick={savePass} color={C.blue} style={{ width: "100%" }} disabled={guardandoPass}>Guardar contraseña</Btn>
          <div style={{ fontSize: 11, color: C.textDim, marginTop: 10, lineHeight: 1.5 }}>
            Con ella se entra a la oficina y es la única que puede modificar datos. Mínimo 6 caracteres.
          </div>
        </Card>

        {/* PINs de barcos */}
        <Card>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 14 }}>⚓ PINs de Socios (4 dígitos)</div>
          {sinPin > 0 && (
            <div style={{ fontSize: 12, color: C.accentL, background: "#1a2f45", border: `1px solid ${C.accent}55`,
                          borderRadius: 8, padding: "8px 12px", marginBottom: 12, lineHeight: 1.5 }}>
              Quedan <strong>{sinPin}</strong> barco(s) sin PIN propio. Hasta que se lo pongas, esos socios no pueden entrar.
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {barcos.filter((b) => b.activo).map((b) => (
              <div key={b.id} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <div style={{ flex: 1, fontSize: 13, color: C.text, fontWeight: 600 }}>
                  {b.nombre}
                  {b.tienePin === false && <span style={{ fontSize: 10, color: C.red, marginLeft: 6 }}>sin PIN</span>}
                </div>
                {pinMsg[b.id] && <span style={{ fontSize: 11, color: pinMsg[b.id] === "✓" ? C.green : C.red }}>{pinMsg[b.id]}</span>}
                <input
                  type="password" maxLength={4} value={pins[b.id] || ""} placeholder="····"
                  onChange={(e) => setPins((p) => ({ ...p, [b.id]: e.target.value.replace(/\D/g, "").slice(0, 4) }))}
                  className="mono"
                  style={{ width: 70, background: C.navy, border: `1px solid ${C.border2}`, color: C.text,
                    padding: "6px 10px", borderRadius: 8, fontSize: 14, textAlign: "center", outline: "none", letterSpacing: 4 }}
                />
                <Btn small onClick={() => savePin(b.id)} color={C.green}>✓</Btn>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: C.textDim, marginTop: 12, lineHeight: 1.5 }}>
            Es la única credencial del socio: ya no hay clave común previa. Se guardan cifrados en el servidor y no
            se pueden volver a leer, ni desde aquí ni desde la base de datos. Si un socio pierde el suyo, ponle uno nuevo.
            Tras 10 intentos fallidos ese barco queda bloqueado 15 minutos.
          </div>
        </Card>

        {/* Copia de seguridad */}
        <Card style={{ gridColumn: "1 / -1", borderColor: `${C.green}40` }}>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 6 }}>💾 Copia de seguridad</div>
          <div style={{ fontSize: 12, color: C.textMid, marginBottom: 14, maxWidth: 640 }}>
            Los datos se guardan en este navegador. Si se borra la caché, se cambia de ordenador o se reinstala Windows, <strong style={{ color: C.accent }}>se pierden</strong>. Descarga una copia con regularidad y guárdala en una memoria USB o en la nube.
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <Btn onClick={exportarBackup} color={C.green}>⬇ Descargar copia (.json)</Btn>
            <label style={{
              display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer",
              background: "transparent", border: `1px solid ${C.border2}`, color: C.textMid,
              padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600,
            }}>
              ⬆ Restaurar copia
              <input type="file" accept=".json,application/json" style={{ display: "none" }}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) importarBackup(f); e.target.value = ""; }} />
            </label>
          </div>
        </Card>

        {/* Gestión de calidades */}
        <Card style={{ gridColumn: "1 / -1" }}>
          <div className="cond" style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 14 }}>🏷️ Calidades de Mejillón</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 16 }}>
            {calidades.map((c) => {
              const nPedidos = Object.values(listas[c.id]?.historial ?? []).length;
              return (
                <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 8, background: C.navy, border: `1px solid ${C.border2}`, borderRadius: 10, padding: "8px 14px" }}>
                  <span className="cond" style={{ fontSize: 15, fontWeight: 700, color: C.text }}>{c.nombre}</span>
                  <span className="mono" style={{ fontSize: 11, color: C.textDim }}>{nPedidos} pedido{nPedidos !== 1 ? "s" : ""}</span>
                  {calidades.length > 1 && (
                    <button onClick={() => {
                      if (nPedidos > 0 && !window.confirm(`La calidad "${c.nombre}" tiene ${nPedidos} pedidos en historial. ¿Confirmas el borrado?`)) return;
                      deleteCalidad(c.id);
                    }} style={{ background: "transparent", border: "none", color: C.red, cursor: "pointer", fontSize: 14, padding: "0 2px", lineHeight: 1 }}>✕</button>
                  )}
                </div>
              );
            })}
          </div>
          <NuevaCalidadForm onAdd={addCalidad} calidades={calidades} />
        </Card>
      </div>
    </div>
  );
}

function NuevaCalidadForm({ onAdd, calidades }) {
  const [nombre, setNombre] = useState("");
  const add = () => {
    const n = nombre.trim();
    if (!n) return;
    if (calidades.some((c) => c.nombre.toLowerCase() === n.toLowerCase())) { alert("Ya existe esa calidad"); return; }
    onAdd(n); setNombre("");
  };
  return (
    <div style={{ display: "flex", gap: 8, maxWidth: 340 }}>
      <Input value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Nueva calidad (ej. Extra)"
        onKeyDown={(e) => e.key === "Enter" && add()} style={{ flex: 1 }} />
      <Btn onClick={add} color={C.green} disabled={!nombre.trim()}>+ Añadir</Btn>
    </div>
  );
}

/* ── APP PRINCIPAL ─────────────────────────────────────────── */
const TABS_OFICINISTA = [
  { id: "lista",       label: "📋 Lista" },
  { id: "pedido",      label: "📦 Pedido" },
  { id: "barcos",      label: "🚢 Flota" },
  { id: "cierres",     label: "🔒 Cierres" },
  { id: "exclusiones", label: "🚫 Exclusiones" },
  { id: "historial",   label: "📜 Historial" },
  { id: "config",      label: "⚙️ Config" },
];

const CALIDADES_DEMO = [
  { id: "q1", nombre: "P2" },
  { id: "q2", nombre: "P1" },
  { id: "q3", nombre: "Europeo" },
  { id: "q4", nombre: "Normal" },
];

export default function App() {
  const [barcos,         setBarcos]         = useState(DEMO_BARCOS);
  const [cierres,        setCierres]        = useState([]);
  const [calidades,      setCalidades]      = useState(CALIDADES_DEMO);
  // listas: { [calidadId]: { slots, historial } }
  const [listas,         setListas]         = useState(() => {
    const init = {};
    CALIDADES_DEMO.forEach((c) => { init[c.id] = { slots: initSlots(DEMO_BARCOS), historial: [] }; });
    return init;
  });
  const [calidadActiva,  setCalidadActiva]  = useState("q1");
  const [pedidoActivo,   setPedidoActivo]   = useState(null); // incluye calidadId
  const [tab,            setTab]            = useState("lista");
  const [role,           setRole]           = useState(null);
  const [patronBarcoId,  setPatronBarcoId]  = useState(null);
  const [vistaSocio,     setVistaSocio]     = useState("posicion"); // socio: "posicion" | "lista"
  const [exclusiones,    setExclusiones]    = useState([]);   // {id, barcoId, calidadId, fechaInicio, fechaFin}
  const [rechazos,       setRechazos]       = useState({});   // { "calidadId:barcoId": contador }
  // Fotos para corregir pedidos con recálculo exacto: { [pedidoId]: foto }. Van APARTE del
  // estado compartido (los socios no las descargan en su refresco de cada 5 s).
  const [fotosPedido,    setFotosPedido]    = useState({});
  const registrarFoto = (id, foto) => setFotosPedido((fs) => podarFotos({ ...fs, [id]: foto }, foto.calidadId));
  const [loaded,         setLoaded]         = useState(false);

  // Derivados de la calidad activa
  const slots    = listas[calidadActiva]?.slots    ?? [];
  const historial = listas[calidadActiva]?.historial ?? [];
  // Cierres vistos desde la calidad activa (acumulado propio de esa calidad).
  const cierresCal = useMemo(() => vistaCierres(cierres, calidadActiva), [cierres, calidadActiva]);
  const setCierresCal = (v) => setCierres((g) =>
    fusionarCierres(g, typeof v === "function" ? v(vistaCierres(g, calidadActiva)) : v, calidadActiva));

  const setSlots = (updater) => setListas((prev) => ({
    ...prev,
    [calidadActiva]: {
      ...prev[calidadActiva],
      slots: typeof updater === "function" ? updater(prev[calidadActiva]?.slots ?? []) : updater,
    },
  }));

  const setHistorial = (updater) => setListas((prev) => ({
    ...prev,
    [calidadActiva]: {
      ...prev[calidadActiva],
      historial: typeof updater === "function" ? updater(prev[calidadActiva]?.historial ?? []) : updater,
    },
  }));

  // Actualiza slots en TODAS las calidades (para alta/baja/edición de barcos)
  const setSlotsTodas = (updaterFn) => setListas((prev) => {
    const next = { ...prev };
    Object.keys(next).forEach((cid) => {
      next[cid] = { ...next[cid], slots: updaterFn(next[cid]?.slots ?? []) };
    });
    return next;
  });

  /* ── PILA DE DESHACER (snapshots del estado operativo) ── */
  const undoStack = useRef([]);
  const [undoCount, setUndoCount] = useState(0);

  // Captura una foto del estado ANTES de una acción destructiva.
  // 'etiqueta' describe la acción para mostrarla en el botón.
  const snapshot = (etiqueta) => {
    undoStack.current.push({
      etiqueta,
      ts: Date.now(),
      data: JSON.parse(JSON.stringify({ barcos, cierres, calidades, listas, exclusiones, rechazos, fotosPedido })),
    });
    // sin límite, pero protegemos memoria por si acaso (1000 acciones)
    if (undoStack.current.length > 1000) undoStack.current.shift();
    setUndoCount(undoStack.current.length);
  };

  const deshacer = () => {
    const snap = undoStack.current.pop();
    if (!snap) return;
    setBarcos(snap.data.barcos);
    setCierres(snap.data.cierres);
    setCalidades(snap.data.calidades);
    setListas(snap.data.listas);
    setExclusiones(snap.data.exclusiones);
    setRechazos(snap.data.rechazos);
    if (snap.data.fotosPedido) setFotosPedido(snap.data.fotosPedido);
    setPedidoActivo(null);
    // si la calidad activa fue borrada en el snapshot, recolócala
    if (!snap.data.calidades.find((c) => c.id === calidadActiva)) {
      setCalidadActiva(snap.data.calidades[0]?.id ?? "");
    }
    setUndoCount(undoStack.current.length);
  };

  const ultimaAccion = undoCount > 0 ? undoStack.current[undoStack.current.length - 1].etiqueta : null;

  /* ── PERSISTENCIA (Supabase + caché local) ── */
  const aplicandoRemoto = useRef(false);   // evita re-guardar lo que acabamos de recibir
  const estadoParcial  = useRef(false);   // true si lo cargado es el estado filtrado de un socio
  const [estadoRed, setEstadoRed] = useState("conectando"); // conectando | online | offline

  // Aplica un objeto de estado (venga de Supabase o de la caché local) al React state
  const aplicarEstado = (s) => {
    if (!s) return;
    // Un estado parcial de socio nunca se aplica en la oficina (se perderían datos al guardar).
    if (s._soloBarco && rolActual() !== "patron") return;
    estadoParcial.current = !!s._soloBarco;
    aplicandoRemoto.current = true;
    if (s.barcos)        setBarcos(s.barcos);
    if (s.cierres)       setCierres(s.cierres);
    if (s.calidades)     setCalidades(s.calidades);
    if (s.listas)        setListas(s.listas);
    if (s.calidadActiva) setCalidadActiva((prev) => prev || s.calidadActiva);
    if (s.exclusiones)   setExclusiones(s.exclusiones);
    if (s.rechazos)      setRechazos(s.rechazos);
    // ojo: oficinistaPass YA NO viaja en el estado; vive solo en el servidor
    setTimeout(() => { aplicandoRemoto.current = false; }, 0);
  };

  /* Entrada a la aplicación. Ya no hay carga automática al abrir la página:
     sin una clave de rol válida el servidor no devuelve nada, así que los datos
     se descargan aquí, después de validar. Devuelve { rol } o { error }. */
  const descargarEstado = async () => {
    // 1) caché local del propio dispositivo, para pintar algo de inmediato
    try {
      // El socio borra la caché completa que pudieran haber dejado versiones anteriores.
      if (rolActual() === "patron") localStorage.removeItem(CACHE_OFICINA);
      const raw = localStorage.getItem(claveCache());
      if (raw) aplicarEstado(JSON.parse(raw));
    } catch (_) {}
    // 2) estado remoto (autoritativo)
    try {
      const remoto = await cargarEstadoRemoto();
      if (remoto) { aplicarEstado(remoto); setEstadoRed("online"); }
      else setEstadoRed("offline");
    } catch (_) {
      setEstadoRed("offline");
    }
    setLoaded(true);
  };

  // La oficina entra con su contraseña.
  const entrarConClave = async (pass) => {
    let rol;
    try {
      rol = await iniciarSesion(pass);
    } catch (_) {
      return { error: "red" };
    }
    if (!rol) return { error: "clave" };
    await descargarEstado();
    await descargarFotos();
    return { rol };
  };

  // Los socios entran con su barco y su PIN, sin clave común previa.
  const entrarComoPatron = async (barcoId, pin) => {
    let b;
    try {
      b = await entrarPatron(barcoId, pin);
    } catch (_) {
      return { error: "red" };
    }
    if (!b) return { error: "pin" };
    await descargarEstado();
    return { barco: b };
  };

  // Cierra la sesión: la clave desaparece de memoria y se corta el sondeo.
  const salir = () => {
    cerrarSesion();
    fotosListas.current = false;
    fotosRemotasOk.current = false;
    setRole(null);
    setPatronBarcoId(null);
    setVistaSocio("posicion");
    setLoaded(false);
  };

  /* Fotos para el recálculo exacto de correcciones: solo oficina.
     Van aparte del estado (RPC propia) para que los socios no las descarguen.
     Solo se suben a Supabase si se pudieron leer de allí, para no pisar las
     del servidor con una copia vacía tras un fallo de red. */
  const fotosRemotasOk = useRef(false);
  const fotosUltimoJson = useRef(null);
  const fotosListas = useRef(false); // no escribir la caché local antes de haberla leído
  const descargarFotos = async () => {
    let local = null;
    try { const raw = localStorage.getItem("mejillon-fotos"); if (raw) local = JSON.parse(raw); } catch (_) {}
    const remoto = await cargarFotosRemoto().catch(() => null);
    fotosRemotasOk.current = remoto !== null;
    const f = remoto && Object.keys(remoto).length ? remoto : (local || remoto || {});
    fotosUltimoJson.current = JSON.stringify(remoto ?? null);
    setFotosPedido(f);
    fotosListas.current = true;
  };
  useEffect(() => {
    if (!loaded || role !== "oficinista" || !fotosListas.current) return;
    const json = JSON.stringify(fotosPedido);
    try { localStorage.setItem("mejillon-fotos", json); } catch (_) {}
    if (fotosRemotasOk.current && json !== fotosUltimoJson.current) {
      fotosUltimoJson.current = json;
      guardarFotosRemoto(fotosPedido);
    }
  }, [fotosPedido, loaded, role]);

  // Guardado: el oficinista escribe en Supabase; todos guardan caché local
  useEffect(() => {
    if (!loaded || aplicandoRemoto.current) return;
    const estado = { barcos, cierres, calidades, listas, calidadActiva, exclusiones, rechazos,
      ...(estadoParcial.current ? { _soloBarco: true } : {}) };
    try { localStorage.setItem(claveCache(), JSON.stringify(estado)); } catch (_) {}
    if (role === "oficinista" && !estadoParcial.current) {
      guardarEstadoRemoto(estado).then((ok) => setEstadoRed(ok ? "online" : "offline"));
    }
  }, [barcos, cierres, calidades, listas, calidadActiva, exclusiones, rechazos, loaded, role]);

  // Polling: socios (y oficinista) refrescan desde Supabase cada 5 s.
  // El oficinista NO se auto-sobrescribe mientras tiene un pedido en curso.
  useEffect(() => {
    if (!loaded) return;
    const id = setInterval(async () => {
      if (role === "oficinista" && pedidoActivo) return; // no pisar trabajo en curso
      try {
        const remoto = await cargarEstadoRemoto();
        if (remoto) { aplicarEstado(remoto); setEstadoRed("online"); }
      } catch (_) {
        setEstadoRed("offline");
      }
    }, 5000);
    return () => clearInterval(id);
  }, [loaded, role, pedidoActivo]);

  /* ── COPIA DE SEGURIDAD (exportar / importar todo el estado en JSON) ── */
  const exportarBackup = () => {
    const estado = { barcos, cierres, calidades, listas, calidadActiva, exclusiones, rechazos, _version: 1, _fecha: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(estado, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `copia_reparto_mejillon_${hoy()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const importarBackup = (file) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const s = JSON.parse(e.target.result);
        if (!s.barcos || !s.listas || !s.calidades) {
          alert("El archivo no es una copia válida del sistema.");
          return;
        }
        if (!window.confirm("Esto reemplazará TODOS los datos actuales por los de la copia. ¿Continuar?")) return;
        setBarcos(s.barcos);
        setCierres(s.cierres ?? []);
        setCalidades(s.calidades);
        setListas(s.listas);
        setCalidadActiva(s.calidades.find((c) => c.id === s.calidadActiva) ? s.calidadActiva : s.calidades[0]?.id ?? "");
        setExclusiones(s.exclusiones ?? []);
        setRechazos(s.rechazos ?? {});
        setFotosPedido({}); // las fotos ya no corresponden a los datos restaurados
        setPedidoActivo(null);
        undoStack.current = [];
        setUndoCount(0);
        alert("Copia restaurada correctamente.");
      } catch (_) {
        alert("No se pudo leer el archivo. ¿Es un JSON de copia válido?");
      }
    };
    reader.readAsText(file);
  };

  /* ── GESTIÓN DE CALIDADES ── */
  const addCalidad = (nombre) => {
    const id = uid();
    setCalidades((cs) => [...cs, { id, nombre }]);
    setListas((prev) => ({ ...prev, [id]: { slots: initSlots(barcos), historial: [] } }));
  };

  const deleteCalidad = (cid) => {
    if (calidades.length <= 1) return;
    snapshot(`Borrar calidad — ${calidades.find((c) => c.id === cid)?.nombre ?? ""}`);
    setCalidades((cs) => cs.filter((c) => c.id !== cid));
    setListas((prev) => { const n = { ...prev }; delete n[cid]; return n; });
    if (calidadActiva === cid) setCalidadActiva(calidades.find((c) => c.id !== cid)?.id ?? "");
  };

  if (!role) {
    return (
      <>
        <GlobalStyles />
        <LoginScreen onClave={entrarConClave} onPatron={entrarComoPatron}
          onLoginOficinista={() => { setRole("oficinista"); setTab("lista"); }}
          onLoginPatron={(bid) => { setRole("patron"); setPatronBarcoId(bid); }} />
      </>
    );
  }

  /* ── VISTA PATRÓN ── */
  if (role === "patron") {
    const barco = barcos.find((b) => b.id === patronBarcoId);
    return (
      <>
        <GlobalStyles />
        <div style={{ minHeight: "100vh", background: C.bg, color: C.text }}>
          <header style={{ background: "#0a1520", borderBottom: `1px solid ${C.border}`, padding: "0 20px", display: "flex", alignItems: "center", gap: 12, height: 52 }}>
            <svg width="28" height="28" viewBox="0 0 48 48">
              <rect x="8" y="14" width="32" height="5" rx="1.5" fill="#f59e0b"/>
              <line x1="13" y1="19" x2="13" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="19" y1="19" x2="19" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="24" y1="19" x2="24" y2="42" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="29" y1="19" x2="29" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="35" y1="19" x2="35" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
              <path d="M4 44 Q12 40 20 44 T36 44 T52 44" fill="none" stroke="#7a99b8" strokeWidth="1.5" opacity="0.6"/>
            </svg>
            <div className="cond" style={{ fontSize: 16, fontWeight: 800, color: C.text, flex: 1 }}>
              {barco?.nombre}
              
            </div>
            <button onClick={salir}
              style={{ background: "transparent", border: `1px solid ${C.border2}`, color: C.textMid, padding: "5px 12px", borderRadius: 8, cursor: "pointer", fontSize: 12 }}>
              Cerrar sesión
            </button>
          </header>
          {/* Selector de calidad para patrón */}
          <div style={{ background: "#0a1520", borderBottom: `1px solid ${C.border}`, display: "flex", overflowX: "auto", padding: "0 20px" }}>
            {calidades.map((c) => (
              <button key={c.id} onClick={() => setCalidadActiva(c.id)} style={{
                padding: "10px 16px", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700,
                fontFamily: "'Barlow Condensed', sans-serif", background: "transparent", whiteSpace: "nowrap",
                color: calidadActiva === c.id ? C.accentL : C.textDim,
                borderBottom: calidadActiva === c.id ? `2px solid ${C.accent}` : "2px solid transparent",
              }}>{c.nombre}</button>
            ))}
          </div>
          {/* Socio: su posición o la lista completa de la calidad (solo lectura) */}
          <div style={{ display: "flex", gap: 8, justifyContent: "center", padding: "14px 20px 0" }}>
            {[["posicion", "👤 Mi Posición"], ["lista", "📋 Lista completa"]].map(([k, t]) => (
              <button key={k} onClick={() => setVistaSocio(k)} style={{
                padding: "6px 16px", borderRadius: 20, cursor: "pointer", fontSize: 12, fontWeight: 700,
                border: `1px solid ${vistaSocio === k ? C.accent : C.border2}`,
                background: vistaSocio === k ? `${C.accent}20` : "transparent",
                color: vistaSocio === k ? C.accentL : C.textMid,
              }}>{t}</button>
            ))}
          </div>
          <main style={{ maxWidth: vistaSocio === "lista" ? 900 : 640, margin: "0 auto", padding: "24px 20px" }}>
            {vistaSocio === "lista" ? (
              <ListaReparto slots={slots} barcos={barcos} cierres={cierresCal} exclusiones={exclusiones} calidadActiva={calidadActiva}
                calidadNombre={calidades.find((c) => c.id === calidadActiva)?.nombre ?? ""} soloLectura />
            ) : (
              <TabVistaBarco barcos={barcos} slots={slots} cierres={cierresCal} fixedBarcoId={patronBarcoId} exclusiones={exclusiones} calidadActiva={calidadActiva}
                historial={historial} rechazos={rechazos} />
            )}
          </main>
        </div>
      </>
    );
  }

  /* ── VISTA OFICINISTA ── */
  /* ── CORREGIR UN PEDIDO (barco equivocado) ── */
  const corregirPedido = (pedidoId, lineaIdx, { barcoId, motivo, autor }) => {
    const pedido = historial.find((p) => p.id === pedidoId);
    const linea = pedido?.lineas[lineaIdx];
    const barcoB = barcos.find((b) => b.id === barcoId);
    if (!pedido || !linea || !barcoB || linea.barcoId === barcoId) return;

    // 1) Recálculo exacto si hay foto de este pedido (y de los posteriores de la calidad).
    let exacto = null, slotB = null;
    const f = fotosPedido[pedidoId];
    if (f && linea.slotId) {
      const asigs = desdeFotoAsigs(f.asigs);
      const iA = asigs.findIndex((a) => a.slotId === linea.slotId);
      const iB = asigs.findIndex((a) => a.barcoId === barcoId);
      if (iA >= 0) {
        if (iB >= 0) slotB = asigs[iB].slotId;
        else {
          const prep = prepararCola(desdeFotoSlots(f.slots), barcosDeFoto(f), f.cierres, f.fecha).slots;
          const delB = prep.filter((x) => x.barcoId === barcoId);
          slotB = (delB.find((x) => x.estado !== "saltando_turno") || delB[0])?.id || null;
        }
        if (slotB) {
          const nuevaB = { slotId: slotB, barcoId, barcoNombre: barcoB.nombre, resultado: "aceptado", bolsas: String(linea.bolsas) };
          let nuevas = asigs.map((a, i) => (i === iA ? { ...a, resultado: "pendiente" } : a));
          nuevas = iB >= 0 ? nuevas.map((a, i) => (i === iB ? nuevaB : a)) : [...nuevas.slice(0, iA + 1), nuevaB, ...nuevas.slice(iA + 1)];
          exacto = recalcularPedidosFresco(fotosPedido, calidadActiva, { slots, cierres: cierresCal, rechazos }, pedidoId, nuevas, slotB);
        }
      }
    }
    if (exacto && exacto.error) {
      alert(`No se puede aplicar la corrección: ${barcos.find((b) => b.id === exacto.error)?.nombre || "un barco"} ` +
        `estaría saltando turno (o ya no existe) en el pedido del ${exacto.fecha} y no habría podido servir. Revisa los datos.`);
      return;
    }

    snapshot(`Corregir pedido — ${pedido.fecha}`);
    const registro = {
      ts: Date.now(), fecha: hoy(), motivo: motivo.trim(), autor: autor.trim(),
      deBarco: linea.barcoNombre, deBarcoId: linea.barcoId ?? null, aBarco: barcoB.nombre, aBarcoId: barcoId,
      bolsas: linea.bolsas, metodo: exacto ? "exacto" : "solo registro",
      ...(exacto ? { pedidosRecalculados: exacto.pedidosRecalculados } : {}),
    };
    const nuevaLinea = {
      ...linea, barcoNombre: barcoB.nombre, barcoId, slotId: exacto ? slotB : linea.slotId,
      correcciones: [...(linea.correcciones || []), registro],
    };
    if (exacto) {
      setSlots(exacto.estado.slots);
      setCierresCal(exacto.estado.cierres);
      setRechazos(exacto.estado.rechazos);
      setFotosPedido(exacto.fotos);
    }
    setHistorial((h) => h.map((p) => (p.id !== pedidoId ? p : {
      ...p, lineas: p.lineas.map((l, i) => (i === lineaIdx ? nuevaLinea : l)),
      // Si el barco correcto figuraba como rechazo en este pedido, deja de serlo.
      ...(p.rechazados ? { rechazados: p.rechazados.filter((r) => r.barcoId !== barcoId) } : {}),
    })));
    if (!exacto) {
      alert("Corrección registrada en el historial. La lista NO se ha modificado: este pedido no tiene foto guardada " +
        "(es anterior a esta función, de hace más de " + MAX_FOTOS + " pedidos, o hubo cambios manuales en la lista). " +
        "Revisa a mano en la pestaña Lista la posición y el cupo de los dos barcos.");
    }
  };

  const calidadNombre = calidades.find((c) => c.id === calidadActiva)?.nombre ?? "";

  if (!loaded) {
    // Solo se llega aquí con sesión abierta: la descarga ya está en marcha.
    return (
      <>
        <GlobalStyles />
        <div style={{ minHeight: "100vh", background: C.bg, display: "flex", alignItems: "center", justifyContent: "center", color: C.textMid }}>
          <div style={{ textAlign: "center" }}>
            <svg width="64" height="64" viewBox="0 0 48 48" style={{ marginBottom: 16 }}>
              <rect x="8" y="14" width="32" height="5" rx="1.5" fill="#f59e0b"/>
              <line x1="13" y1="19" x2="13" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="19" y1="19" x2="19" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="24" y1="19" x2="24" y2="42" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="29" y1="19" x2="29" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
              <line x1="35" y1="19" x2="35" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
              <path d="M4 44 Q12 40 20 44 T36 44 T52 44" fill="none" stroke="#7a99b8" strokeWidth="1.5" opacity="0.6"/>
            </svg>
            Cargando datos...
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <GlobalStyles />
      <div style={{ minHeight: "100vh", background: C.bg, color: C.text, fontFamily: "'Barlow', sans-serif" }}>
        {/* Header */}
        <header className="no-print" style={{ background: "#0a1520", borderBottom: `1px solid ${C.border}`, padding: "0 24px", display: "flex", alignItems: "center", gap: 16, height: 56 }}>
          <svg width="32" height="32" viewBox="0 0 48 48">
            <rect x="8" y="14" width="32" height="5" rx="1.5" fill="#f59e0b"/>
            <line x1="13" y1="19" x2="13" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="19" y1="19" x2="19" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="24" y1="19" x2="24" y2="42" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="29" y1="19" x2="29" y2="44" stroke="#3b82f6" strokeWidth="1.6"/>
            <line x1="35" y1="19" x2="35" y2="40" stroke="#3b82f6" strokeWidth="1.6"/>
            <path d="M4 44 Q12 40 20 44 T36 44 T52 44" fill="none" stroke="#7a99b8" strokeWidth="1.5" opacity="0.6"/>
          </svg>
          <div>
            <div className="cond" style={{ fontSize: 18, fontWeight: 800, color: C.text, lineHeight: 1.1 }}>Reparto de Mejillón Fresco</div>
            <div style={{ fontSize: 11, color: C.textDim, letterSpacing: "0.06em" }}>ASOCIACIÓN DE PRODUCTORES DE MEJILLÓN</div>
          </div>
          {pedidoActivo && (
            <div style={{ fontSize: 12, fontWeight: 700, color: C.accent, background: "#1a1400", border: `1px solid ${C.accent}50`, padding: "4px 14px", borderRadius: 20 }}>
              ⚠ Pedido en curso — {pedidoActivo.fecha} — {calidadNombre}
            </div>
          )}
          <button
            onClick={deshacer}
            disabled={undoCount === 0}
            title={ultimaAccion ? `Deshacer: ${ultimaAccion}` : "No hay nada que deshacer"}
            style={{
              marginLeft: "auto", display: "flex", alignItems: "center", gap: 6,
              background: undoCount === 0 ? "transparent" : "#1a2f45",
              border: `1px solid ${undoCount === 0 ? C.border : C.accent}50`,
              color: undoCount === 0 ? C.textDim : C.accentL,
              padding: "5px 14px", borderRadius: 8,
              cursor: undoCount === 0 ? "not-allowed" : "pointer",
              fontSize: 12, fontWeight: 700, opacity: undoCount === 0 ? 0.5 : 1,
            }}>
            ↩ Deshacer{undoCount > 0 ? ` (${undoCount})` : ""}
          </button>
          {ultimaAccion && (
            <span style={{ fontSize: 11, color: C.textDim, maxWidth: 200, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {ultimaAccion}
            </span>
          )}
          <button onClick={salir} style={{ background: "transparent", border: `1px solid ${C.border2}`, color: C.textMid, padding: "5px 14px", borderRadius: 8, cursor: "pointer", fontSize: 12 }}>
            Cerrar sesión
          </button>
        </header>

        {/* Selector de calidades */}
        <div className="no-print" style={{ background: "#0d1c2b", borderBottom: `1px solid ${C.border2}`, display: "flex", overflowX: "auto", padding: "0 24px", gap: 4, alignItems: "center" }}>
          <span style={{ fontSize: 10, color: C.textDim, fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase", marginRight: 8, whiteSpace: "nowrap" }}>Calidad:</span>
          {calidades.map((c) => (
            <button key={c.id} onClick={() => { setCalidadActiva(c.id); setPedidoActivo(null); }} style={{
              padding: "8px 18px", border: "none", cursor: "pointer",
              fontFamily: "'Barlow Condensed', sans-serif", fontSize: 13, fontWeight: 800,
              letterSpacing: "0.06em", background: "transparent", whiteSpace: "nowrap",
              color: calidadActiva === c.id ? "#fff" : C.textDim,
              borderBottom: calidadActiva === c.id ? `3px solid ${C.accent}` : "3px solid transparent",
              textTransform: "uppercase",
            }}>{c.nombre}</button>
          ))}
        </div>

        {/* Tabs de sección */}
        <nav className="no-print" style={{ background: "#0a1520", borderBottom: `1px solid ${C.border}`, display: "flex", overflowX: "auto", padding: "0 24px" }}>
          {TABS_OFICINISTA.map((t) => (
            <button key={t.id} onClick={() => setTab(t.id)} style={{
              padding: "11px 18px", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700,
              letterSpacing: "0.04em", fontFamily: "'Barlow Condensed', sans-serif",
              background: "transparent", whiteSpace: "nowrap",
              color: tab === t.id ? C.accentL : C.textDim,
              borderBottom: tab === t.id ? `2px solid ${C.accent}` : "2px solid transparent",
            }}>{t.label}</button>
          ))}
        </nav>

        <main style={{ maxWidth: 960, margin: "0 auto", padding: "28px 24px" }}>
          {tab === "lista"     && <TabLista      slots={slots} barcos={barcos} cierres={cierresCal} calidadNombre={calidadNombre} setSlots={setSlots} exclusiones={exclusiones} calidadActiva={calidadActiva} fotosPedido={fotosPedido} historial={historial} />}
          {tab === "pedido"    && <TabPedido     slots={slots} barcos={barcos} cierres={cierresCal} setCierres={setCierresCal} setSlots={setSlots} setHistorial={setHistorial} historial={historial} pedidoActivo={pedidoActivo} setPedidoActivo={setPedidoActivo} calidadNombre={calidadNombre} exclusiones={exclusiones} setExclusiones={setExclusiones} rechazos={rechazos} setRechazos={setRechazos} calidadActiva={calidadActiva} snapshot={snapshot}  registrarFoto={registrarFoto} />}
          {tab === "barcos"    && <TabBarcos     barcos={barcos} slots={slots} cierres={cierresCal} listas={listas} calidades={calidades} calidadNombre={calidadNombre} setBarcos={setBarcos} setSlots={setSlots} setSlotsTodas={setSlotsTodas} setCierres={setCierres} snapshot={snapshot} />}
          {tab === "cierres"   && <TabCierres    barcos={barcos} cierres={cierres} setCierres={setCierres} listas={listas} calidades={calidades} snapshot={snapshot} />}
          {tab === "exclusiones" && <TabExclusiones barcos={barcos} exclusiones={exclusiones} setExclusiones={setExclusiones} calidades={calidades} calidadActiva={calidadActiva} snapshot={snapshot} />}
          {tab === "historial" && <TabHistorial  historial={historial} calidadNombre={calidadNombre} setHistorial={setHistorial} snapshot={snapshot}
                                    barcos={barcos} fotosPedido={fotosPedido} calidadActiva={calidadActiva} bloqueado={!!pedidoActivo} onCorregir={corregirPedido} />}
          {tab === "config"    && <TabConfiguracion barcos={barcos} setBarcos={setBarcos} calidades={calidades} addCalidad={addCalidad} deleteCalidad={deleteCalidad} listas={listas} exportarBackup={exportarBackup} importarBackup={importarBackup} />}
        </main>
      </div>
    </>
  );
}