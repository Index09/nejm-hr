/**
 * The only two shapes a successful response can take.
 * Both the dashboard and the mobile app can rely on them blindly.
 */

/** { success, message, data } */
function ok(res, data = null, message = 'OK', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

/** 201 helper */
function created(res, data = null, message = 'Created') {
  return ok(res, data, message, 201);
}

/**
 * { success, data: { items, pagination } }
 * `meta` lets an endpoint attach extra context (counters, totals, filters).
 */
function paginated(res, { items, total, page, limit }, message = 'OK', meta = null) {
  const pages = limit > 0 ? Math.ceil(total / limit) : 0;
  const body = {
    success: true,
    message,
    data: {
      items,
      pagination: {
        page,
        limit,
        total,
        pages,
        hasNext: page < pages,
        hasPrev: page > 1,
      },
    },
  };
  if (meta) body.data.meta = meta;
  return res.status(200).json(body);
}

module.exports = { ok, created, paginated };
