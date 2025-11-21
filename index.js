import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import pkg from "pg";
import bcrypt from "bcryptjs";


dotenv.config();
const { Pool } = pkg;

const app = express();
app.use(cors());
app.use(express.json());

// Conexión a PostgreSQL usando DATABASE_URL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // necesario en Render
});

// ------------------------------------------------------------------
// 1) Datos del niño
// ------------------------------------------------------------------
app.get("/ninos/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `SELECT 
          id_nino,
          nombre,
          apellido,
          fecha_nacimiento,
          diagnostico,
          fecha_inicio_terapia,
          nivel_movilidad,
          tipo_paralisis,
          gmfcs_nivel,
          lado_afectado,
          objetivos_terapia,
          movimientos_prohibidos,
          email
       FROM nino
       WHERE id_nino = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Niño no encontrado" });
    }

    res.json(result.rows[0]);
  } catch (e) {
    console.error("❌ Error en GET /ninos/:id:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});


// ------------------------------------------------------------------
// 1.b) Lista de niños (para el panel de Kine)
// ------------------------------------------------------------------
app.get("/ninos", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
          id_nino,
          nombre,
          apellido,
          diagnostico,
          nivel_movilidad,
          tipo_paralisis,
          gmfcs_nivel
       FROM nino
       ORDER BY nombre, apellido`
    );

    res.json(result.rows);
  } catch (e) {
    console.error("❌ Error en GET /ninos:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});



// ------------------------------------------------------------------
// 2) Cuidadores del niño
// ------------------------------------------------------------------
app.get("/ninos/:id/cuidadores", async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `SELECT c.id_cuidador,
              c.nombre,
              c.parentesco,
              c.telefono,
              nc.es_principal
       FROM nino_cuidador nc
       JOIN cuidador c ON c.id_cuidador = nc.id_cuidador
       WHERE nc.id_nino = $1
       ORDER BY nc.es_principal DESC, c.nombre`,
      [id]
    );

    res.json(result.rows);
  } catch (e) {
    console.error("❌ Error en GET /ninos/:id/cuidadores:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});

// ------------------------------------------------------------------
// 3) Plan de ejercicios del niño (solo el plan más reciente)
// ------------------------------------------------------------------
app.get("/ninos/:id/plan", async (req, res) => {
  try {
    const { id } = req.params;

    const planResult = await pool.query(
      `SELECT id_plan, fecha_inicio, profesional, notas
       FROM plan_ejercicio
       WHERE id_nino = $1
       ORDER BY fecha_inicio DESC, id_plan DESC
       LIMIT 1`,
      [id]
    );

    if (planResult.rows.length === 0) {
      return res.json({ plan: null, ejercicios: [] });
    }

    const plan = planResult.rows[0];

    const detallesResult = await pool.query(
      `SELECT
          ped.id_detalle,
          ped.id_ejercicio,
          ped.lado,
          ped.repeticiones,
          ped.duracion,
          ped.rango_objetivo,
          ped.rango_seguro_max,
          ped.tilt_max,
          ped.duracion_objetivo,
          e.nombre,
          e.zona_cuerpo,
          e.unidad_tiempo,
          e.tiene_rango,
          e.tiene_temblor,
          te.nombre AS tipo_ejercicio
       FROM plan_ejercicio_detalle ped
       JOIN ejercicio e ON e.id_ejercicio = ped.id_ejercicio
       JOIN tipo_ejercicio te ON te.id_tipo_ejercicio = e.id_tipo_ejercicio
       WHERE ped.id_plan = $1
       ORDER BY ped.id_detalle`,
      [plan.id_plan]
    );

    res.json({
      plan,
      ejercicios: detallesResult.rows,
    });
  } catch (e) {
    console.error("❌ Error en GET /ninos/:id/plan:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});


// ------------------------------------------------------------------
//  Crear o ACTUALIZAR el ÚNICO plan de ejercicios de un niño
//  POST /ninos/:id/plan
//  - Si el niño NO tiene plan: lo crea
//  - Si YA tiene plan: actualiza cabecera y reemplaza todos los ejercicios
// ------------------------------------------------------------------
// ------------------------------------------------------------------
//  Crear o ACTUALIZAR el ÚNICO plan de ejercicios de un niño
// ------------------------------------------------------------------
app.post("/ninos/:id/plan", async (req, res) => {
  const { id } = req.params;
  const {
    fecha_inicio,
    profesional,
    notas,
    ejercicios = []
  } = req.body;

  if (!fecha_inicio || !profesional || ejercicios.length === 0) {
    return res.status(400).json({
      error: "Se requieren fecha_inicio, profesional y al menos un ejercicio."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // 1) Buscar si el niño ya tiene un solo plan
    const existingPlan = await client.query(
      `SELECT id_plan FROM plan_ejercicio WHERE id_nino = $1 LIMIT 1`,
      [id]
    );

    let id_plan;
    let plan;

    if (existingPlan.rows.length > 0) {
      // 👉 Ya tiene plan → actualizar
      id_plan = existingPlan.rows[0].id_plan;

      const planResult = await client.query(
        `UPDATE plan_ejercicio
         SET fecha_inicio = $1,
             profesional  = $2,
             notas        = $3
         WHERE id_plan = $4
         RETURNING id_plan, fecha_inicio, profesional, notas`,
        [fecha_inicio, profesional, notas || null, id_plan]
      );

      plan = planResult.rows[0];

      // borrar ejercicios antiguos
      await client.query(`DELETE FROM plan_ejercicio_detalle WHERE id_plan = $1`, [id_plan]);

    } else {
      // 👉 No existe → crear
      const planResult = await client.query(
        `INSERT INTO plan_ejercicio (id_nino, fecha_inicio, profesional, notas)
         VALUES ($1, $2, $3, $4)
         RETURNING id_plan, fecha_inicio, profesional, notas`,
        [id, fecha_inicio, profesional, notas || null]
      );

      plan = planResult.rows[0];
      id_plan = plan.id_plan;
    }

    // ⭐⭐⭐ AQUI VA LA LÍNEA QUE PREGUNTASTE ⭐⭐⭐
    // → Actualizar inicio de terapia SOLO si estaba vacío
    await client.query(
      `UPDATE nino
       SET fecha_inicio_terapia = $1
       WHERE id_nino = $2 AND fecha_inicio_terapia IS NULL`,
      [fecha_inicio, id]
    );
    // ⭐⭐⭐ FIN DEL BLOQUE IMPORTANTE ⭐⭐⭐


    // 2) Insertar ejercicios nuevos
    const detallesInsertados = [];

    for (const ej of ejercicios) {
      const {
        id_ejercicio,
        lado,
        repeticiones,
        duracion,
        rango_objetivo,
        rango_seguro_max,
        tilt_max,
        duracion_objetivo
      } = ej;

      const detResult = await client.query(
        `INSERT INTO plan_ejercicio_detalle
           (id_plan, id_ejercicio, lado, repeticiones, duracion,
            rango_objetivo, rango_seguro_max, tilt_max, duracion_objetivo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id_detalle, id_ejercicio, lado, repeticiones, duracion,
                   rango_objetivo, rango_seguro_max, tilt_max, duracion_objetivo`,
        [
          id_plan,
          id_ejercicio,
          lado || null,
          repeticiones || null,
          duracion || null,
          rango_objetivo ?? null,
          rango_seguro_max ?? null,
          tilt_max ?? null,
          duracion_objetivo ?? null
        ]
      );

      detallesInsertados.push(detResult.rows[0]);
    }

    await client.query("COMMIT");

    return res.json({
      ok: true,
      plan,
      ejercicios: detallesInsertados
    });

  } catch (e) {
    await client.query("ROLLBACK");
    console.error("❌ Error en POST /ninos/:id/plan:", e);
    res.status(500).json({ error: "DB_ERROR" });
  } finally {
    client.release();
  }
});

    



// ------------------------------------------------------------------
//  Reporte resumido por niño (para gráficas del Kine)
// ------------------------------------------------------------------
// ------------------------------------------------------------------
//  Reporte resumido por niño (para gráficas del Kine)
//  GET /reportes/ninos/:id/resumen?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
//  - Agrupa por ejercicio
//  - Usa filtros de fecha (sesion.fecha)
// ------------------------------------------------------------------
app.get("/reportes/ninos/:id/resumen", async (req, res) => {
  try {
    const { id } = req.params;
    const { desde, hasta } = req.query;

    // Construimos filtros dinámicos por fecha
    const params = [id];
    let filtrosFecha = "";

    if (desde) {
      params.push(desde);
      filtrosFecha += ` AND s.fecha >= $${params.length}`;
    }

    if (hasta) {
      params.push(hasta);
      filtrosFecha += ` AND s.fecha <= $${params.length}`;
    }

    // Si no viene ningún rango, usamos por defecto los últimos 7 días
    let filtroDefault = "";
    if (!desde && !hasta) {
      filtroDefault = " AND s.fecha >= (CURRENT_DATE - INTERVAL '7 days')";
    }

    const result = await pool.query(
      `SELECT 
          e.id_ejercicio,
          e.nombre AS ejercicio,
          -- suma de repeticiones realizadas en el período
          SUM(se.repeticiones_real) AS repeticiones_totales,
          -- mejor rango logrado en el período
          MAX(se.mejor_rango_dia) AS mejor_rango,
          -- mejor tiempo (el menor) en el período
          MIN(se.mejor_tiempo_dia) AS mejor_tiempo,
          -- nota IA promedio del período
          AVG(se.nota_promedio) AS nota_promedio,
          -- cantidad de sesiones donde apareció ese ejercicio
          COUNT(se.id_sesion_ejercicio) AS sesiones_con_ejercicio
       FROM sesion_ejercicio se
       JOIN ejercicio e ON e.id_ejercicio = se.id_ejercicio
       JOIN sesion s ON s.id_sesion = se.id_sesion
       JOIN plan_ejercicio p ON p.id_plan = s.id_plan
       WHERE p.id_nino = $1
         ${filtrosFecha}
         ${filtroDefault}
       GROUP BY e.id_ejercicio, e.nombre
       ORDER BY e.nombre`,
      params
    );

    res.json(result.rows);

  } catch (e) {
    console.error("❌ Error en GET /reportes/ninos/:id/resumen:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});
// ------------------------------------------------------------------
//  Detalle de sesiones por niño (para evolución en el tiempo)
//  GET /reportes/ninos/:id/detalle?ejercicio_id=..&desde=YYYY-MM-DD&hasta=YYYY-MM-DD
// ------------------------------------------------------------------
app.get("/reportes/ninos/:id/detalle", async (req, res) => {
  try {
    const { id } = req.params;
    const { ejercicio_id, desde, hasta } = req.query;

    const params = [id];
    let filtros = "";

    // Filtro por ejercicio (opcional)
    if (ejercicio_id) {
      params.push(ejercicio_id);
      filtros += ` AND e.id_ejercicio = $${params.length}`;
    }

    // Filtros por fecha (opcionales)
    if (desde) {
      params.push(desde);
      filtros += ` AND s.fecha >= $${params.length}`;
    }

    if (hasta) {
      params.push(hasta);
      filtros += ` AND s.fecha <= $${params.length}`;
    }

    // Si no viene ningún rango, usamos últimos 30 días
    let filtroDefault = "";
    if (!desde && !hasta) {
      filtroDefault = " AND s.fecha >= (CURRENT_DATE - INTERVAL '30 days')";
    }

    const result = await pool.query(
      `SELECT
          s.fecha,
          se.id_sesion_ejercicio,
          e.id_ejercicio,
          e.nombre AS ejercicio,
          se.repeticiones_real,
          se.mejor_rango_dia,
          se.mejor_tiempo_dia,
          se.nota_promedio,
          se.estado
       FROM sesion_ejercicio se
       JOIN sesion s ON s.id_sesion = se.id_sesion
       JOIN plan_ejercicio p ON p.id_plan = s.id_plan
       JOIN ejercicio e ON e.id_ejercicio = se.id_ejercicio
       WHERE p.id_nino = $1
         ${filtros}
         ${filtroDefault}
       ORDER BY s.fecha ASC, e.nombre`,
      params
    );

    res.json(result.rows);
  } catch (e) {
    console.error("❌ Error en GET /reportes/ninos/:id/detalle:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});


// ----------------------------------------------------------
//  POST /ninos  → Registrar paciente + usuario + cuidador
// ----------------------------------------------------------
app.post("/ninos", async (req, res) => {
  const {
    nombre,
    apellido,
    edad,
    fecha_nacimiento,
    diagnostico,
    fecha_inicio_terapia,
    nivel_movilidad,
    tipo_paralisis,
    gmfcs_nivel,
    lado_afectado,
    info_medica_adicional,
    objetivos_terapia,
    movimientos_prohibidos,
    email,
    password,
    cuidador_nombre,
    cuidador_relacion,
    cuidador_telefono
  } = req.body;

  try {
    // Validación básica
    if (!nombre || !email || !password) {
      return res.status(400).json({ error: "Faltan campos obligatorios" });
    }

    // Encriptar contraseña
    const password_hash = await bcrypt.hash(password, 10);

    // Insertar niño
    const niñoResult = await pool.query(
      `INSERT INTO nino
         (nombre, apellido, fecha_nacimiento, diagnostico,
          fecha_inicio_terapia, nivel_movilidad, tipo_paralisis,
          gmfcs_nivel, lado_afectado, objetivos_terapia,
          movimientos_prohibidos, email, password_hash)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id_nino`,
      [
        nombre,
        apellido,
        fecha_nacimiento,
        diagnostico,
        fecha_inicio_terapia,
        nivel_movilidad,
        tipo_paralisis,
        gmfcs_nivel,
        lado_afectado,
        objetivos_terapia,
        movimientos_prohibidos,
        email,
        password_hash
      ]
    );

    const id_nino = niñoResult.rows[0].id_nino;

    // Insertar cuidador si viene información
    if (cuidador_nombre && cuidador_relacion) {
      const cuidadorResult = await pool.query(
        `INSERT INTO cuidador (nombre, parentesco, telefono)
         VALUES ($1, $2, $3)
         RETURNING id_cuidador`,
        [cuidador_nombre, cuidador_relacion, cuidador_telefono]
      );

      const id_cuidador = cuidadorResult.rows[0].id_cuidador;

      await pool.query(
        `INSERT INTO nino_cuidador (id_nino, id_cuidador, es_principal)
         VALUES ($1, $2, true)`,
        [id_nino, id_cuidador]
      );
    }

    return res.json({
      ok: true,
      id_nino
    });

  } catch (e) {
    console.error("❌ Error en POST /ninos:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});
        // ------------------------------------------------------------------
//  Actualizar datos del niño (ficha clínica)
//  PUT /ninos/:id
// ------------------------------------------------------------------
app.put("/ninos/:id", async (req, res) => {
  const { id } = req.params;

  // Campos que PERMITIMOS actualizar desde el panel del Kine
  const {
    nombre,
    apellido,
    fecha_nacimiento,
    diagnostico,
    fecha_inicio_terapia,
    nivel_movilidad,
    tipo_paralisis,
    gmfcs_nivel,
    lado_afectado,
    objetivos_terapia,
    movimientos_prohibidos,
    email
    // OJO: password no se actualiza aquí, sería otro endpoint
  } = req.body;

  // Construimos dinámicamente el SET sólo con lo que venga en el body
  const campos = [];
  const valores = [];
  let idx = 1;

  function agregarCampo(nombreCampo, valor) {
    if (valor !== undefined) {
      campos.push(`${nombreCampo} = $${idx++}`);
      valores.push(valor);
    }
  }

  agregarCampo("nombre", nombre);
  agregarCampo("apellido", apellido);
  agregarCampo("fecha_nacimiento", fecha_nacimiento);
  agregarCampo("diagnostico", diagnostico);
  agregarCampo("fecha_inicio_terapia", fecha_inicio_terapia);
  agregarCampo("nivel_movilidad", nivel_movilidad);
  agregarCampo("tipo_paralisis", tipo_paralisis);
  agregarCampo("gmfcs_nivel", gmfcs_nivel);
  agregarCampo("lado_afectado", lado_afectado);
  agregarCampo("objetivos_terapia", objetivos_terapia);
  agregarCampo("movimientos_prohibidos", movimientos_prohibidos);
  agregarCampo("email", email);

  if (campos.length === 0) {
    return res
      .status(400)
      .json({ error: "No se envió ningún campo para actualizar." });
  }

  valores.push(id); // último parámetro es el id_nino

  try {
    const result = await pool.query(
      `UPDATE nino
       SET ${campos.join(", ")}
       WHERE id_nino = $${idx}
       RETURNING
         id_nino,
         nombre,
         apellido,
         fecha_nacimiento,
         diagnostico,
         fecha_inicio_terapia,
         nivel_movilidad,
         tipo_paralisis,
         gmfcs_nivel,
         lado_afectado,
         objetivos_terapia,
         movimientos_prohibidos,
         email`,
      valores
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Niño no encontrado" });
    }

    res.json({
      ok: true,
      nino: result.rows[0]
    });
  } catch (e) {
    console.error("❌ Error en PUT /ninos/:id:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});


// ----------------------------------------------------------
//  Login del niño
// ----------------------------------------------------------
app.post("/login", async (req, res) => {
  const { email, password } = req.body;

  try {
    if (!email || !password) {
      return res.status(400).json({ error: "Email y contraseña requeridos" });
    }

    const result = await pool.query(
      `SELECT id_nino, nombre, apellido, email, password_hash
       FROM nino
       WHERE email = $1`,
      [email]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    const user = result.rows[0];

    const match = await bcrypt.compare(password, user.password_hash);

    if (!match) {
      return res.status(401).json({ error: "Contraseña incorrecta" });
    }

    // Login ok
    res.json({
      ok: true,
      id_nino: user.id_nino,
      nombre: user.nombre,
      apellido: user.apellido,
      email: user.email
    });

  } catch (e) {
    console.error("❌ Error en POST /login:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});




// ------------------------------------------------------------------
// 4) Registro de ejercicio desde la cámara IA
// ------------------------------------------------------------------
app.post("/ejercicios/registro", async (req, res) => {
  const body = req.body;

  try {
    // 1) Obtener plan activo del niño
    const planResult = await pool.query(
      `SELECT id_plan 
       FROM plan_ejercicio
       WHERE id_nino = $1
       ORDER BY fecha_inicio DESC
       LIMIT 1`,
      [body.nino_id]
    );

    if (planResult.rows.length === 0) {
      return res.status(400).json({ error: "No hay plan activo para este niño." });
    }

    const id_plan = planResult.rows[0].id_plan;

    // 2) Normalizar fecha
    const fechaISO = new Date(body.fecha || Date.now());
    const soloFecha = fechaISO.toISOString().split("T")[0];

    // 3) Buscar sesión del día
    let sesion = await pool.query(
      `SELECT id_sesion FROM sesion
       WHERE id_plan = $1 AND fecha = $2`,
      [id_plan, soloFecha]
    );

    let id_sesion;

    if (sesion.rows.length === 0) {
      // crear sesión
      const nueva = await pool.query(
        `INSERT INTO sesion (id_plan, fecha)
         VALUES ($1, $2)
         RETURNING id_sesion`,
        [id_plan, soloFecha]
      );
      id_sesion = nueva.rows[0].id_sesion;
    } else {
      id_sesion = sesion.rows[0].id_sesion;
    }

    // 4) Procesar repeticiones recibidas
    const reps = body.metricas || [];

    const mejorRango = Math.max(...reps.map(r => r.rango_mejor || 0));
    const mejorTiempo = Math.max(...reps.map(r => r.tiempo_seg || 0));

    const notas = reps.map(r => r.nota_ia || 0);
    const notaProm = notas.length > 0
      ? notas.reduce((a, b) => a + b, 0) / notas.length
      : null;

    const estado =
      body.repeticiones_completadas >= body.repeticiones_objetivo
        ? "COMPLETO"
        : "PARCIAL";

    // 5) Insertar resumen del ejercicio del día
    const se = await pool.query(
      `INSERT INTO sesion_ejercicio
        (id_sesion, id_ejercicio, repeticiones_real,
         mejor_rango_dia, mejor_tiempo_dia, nota_promedio, estado)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id_sesion_ejercicio`,
      [
        id_sesion,
        body.ejercicio_id,
        body.repeticiones_completadas,
        mejorRango,
        mejorTiempo,
        notaProm,
        estado
      ]
    );

    const id_sesion_ejercicio = se.rows[0].id_sesion_ejercicio;

    // 6) Insertar cada repetición individual
    for (const rep of reps) {
      await pool.query(
        `INSERT INTO repeticion_ejercicio
           (id_sesion_ejercicio, numero_repeticion,
            rango_mejor, tiempo_seg, nota_ia, hubo_temblor)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          id_sesion_ejercicio,
          rep.numero_repeticion,
          rep.rango_mejor || null,
          rep.tiempo_seg || null,
          rep.nota_ia || null,
          rep.hubo_temblor
        ]
      );
    }

    return res.json({
      ok: true,
      id_sesion,
      id_sesion_ejercicio
    });

  } catch (e) {
    console.error("❌ Error en POST /ejercicios/registro:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});
// ------------------------------------------------------------------
//  Detalle de un ejercicio dentro de un plan
//  GET /planes-detalle/:id_detalle
// ------------------------------------------------------------------
app.get("/planes-detalle/:id_detalle", async (req, res) => {
  const { id_detalle } = req.params;

  try {
    const result = await pool.query(
      `SELECT
          ped.id_detalle,
          ped.id_plan,
          ped.id_ejercicio,
          ped.lado,
          ped.repeticiones,
          ped.duracion,
          ped.rango_objetivo,
          ped.rango_seguro_max,
          ped.tilt_max,
          ped.duracion_objetivo,
          e.nombre,
          e.zona_cuerpo,
          e.unidad_tiempo,
          e.tiene_rango,
          e.tiene_temblor,
          te.nombre AS tipo_ejercicio
       FROM plan_ejercicio_detalle ped
       JOIN ejercicio e ON e.id_ejercicio = ped.id_ejercicio
       JOIN tipo_ejercicio te ON te.id_tipo_ejercicio = e.id_tipo_ejercicio
       WHERE ped.id_detalle = $1`,
      [id_detalle]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Detalle no encontrado" });
    }

    // devolvemos solo un ejercicio
    res.json(result.rows[0]);
  } catch (e) {
    console.error("❌ Error en GET /planes-detalle/:id_detalle:", e);
    res.status(500).json({ error: "DB_ERROR" });
  }
});


// Test de conexión
pool.connect()
  .then(() => console.log("✅ Conectado a PostgreSQL correctamente"))
  .catch(err => console.error("❌ Error conectando a PostgreSQL:", err));

// Ruta raíz (ya la tienes funcionando)
app.get("/", (req, res) => {
  res.send("API IA-KINE funcionando 👍");
});



const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("🚀 Servidor IA-KINE escuchando en puerto", PORT);
});













