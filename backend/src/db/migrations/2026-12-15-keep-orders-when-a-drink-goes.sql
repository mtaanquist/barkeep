-- Deleting a drink used to delete every order for it, open ones included.
-- Orders keep their own copy of the drink's name, so they can outlive it: now
-- the order stays and only loses its link to the drink.
--
-- SQLite can't change that rule on a table in place, so the table is built
-- again with the same rows, numbers and times.
CREATE TABLE orders_rebuilt (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bar_id INTEGER NOT NULL,
    customer_name TEXT NOT NULL,
    drink_id INTEGER,
    drink_title TEXT NOT NULL,
    status TEXT DEFAULT 'new',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (bar_id) REFERENCES bars (id) ON DELETE CASCADE,
    FOREIGN KEY (drink_id) REFERENCES drinks (id) ON DELETE SET NULL
);

-- A drink already gone leaves the order without a link. An order whose bar is
-- gone could never be seen again, and removing the bar was meant to take it.
INSERT INTO orders_rebuilt
       (id, bar_id, customer_name, drink_id, drink_title, status, created_at, updated_at)
SELECT o.id, o.bar_id, o.customer_name,
       CASE WHEN EXISTS (SELECT 1 FROM drinks d WHERE d.id = o.drink_id)
            THEN o.drink_id END,
       o.drink_title, o.status, o.created_at, o.updated_at
  FROM orders o
 WHERE EXISTS (SELECT 1 FROM bars b WHERE b.id = o.bar_id);

-- Carry on numbering where the old table left off, so a number an order once
-- had is never handed out again.
DELETE FROM sqlite_sequence WHERE name = 'orders_rebuilt';
INSERT INTO sqlite_sequence (name, seq)
SELECT 'orders_rebuilt', seq FROM sqlite_sequence WHERE name = 'orders';

DROP TABLE orders;

ALTER TABLE orders_rebuilt RENAME TO orders;

CREATE INDEX IF NOT EXISTS idx_orders_bar_status ON orders(bar_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
