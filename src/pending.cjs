// Successful ACKs remove rows from the next query. Count only the failures
// toward the offset so a page of old errors cannot hide newer messages.
async function deliverPending(db, me, closing, deliverAndAck) {
  const pageSize = 25;
  let failed = 0;
  while (!closing()) {
    const {data: rows, error} = await db.from('gk_events').select('*')
      .eq('recipient', me).is('delivered_at', null).order('created_at').order('id')
      .range(failed, failed + pageSize - 1);
    if (error) throw error;
    for (const row of rows) {
      if (closing()) return;
      try {
        await deliverAndAck(row);
      } catch (error) {
        failed++;
        console.error(row.id, error.message);
      }
    }
    if (rows.length < pageSize) return;
  }
}
module.exports = {deliverPending};
