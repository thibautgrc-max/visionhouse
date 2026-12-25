-- À exécuter dans une base dédiée aux statistiques, pas dans la base de commandes.
CREATE TABLE IF NOT EXISTS vh_qr_daily (
  day date NOT NULL,
  event text NOT NULL CHECK (event IN ('view','click_shop','click_tiktok','click_whatnot')),
  total bigint NOT NULL CHECK (total > 0),
  PRIMARY KEY(day,event)
);
