/*
  OPTIONAL: a Firebird user that can only READ a SAGA firm database.
  Run as SYSDBA with isql (one firm database at a time), e.g.
    isql -user SYSDBA -password <password> "localhost:C:\SAGA C.3.0\0001\cont_baza.fdb" -i readonly-user.sql
  Change the password below first. CREATE USER is needed once per server;
  the GRANT block is needed once per firm database (and again after SAGA
  adds new tables in an update). Then set SAGA_FB_USER=SAGA_MCP_RO.
  Remove with: DROP USER SAGA_MCP_RO;
*/
CREATE USER SAGA_MCP_RO PASSWORD 'change-me' USING PLUGIN Srp;
COMMIT;

SET TERM ^ ;
EXECUTE BLOCK AS
  DECLARE VARIABLE t VARCHAR(63);
BEGIN
  FOR SELECT TRIM(RDB$RELATION_NAME) FROM RDB$RELATIONS
       WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
        AND RDB$RELATION_NAME NOT IN ('SALARIATI', 'CALCULE', 'CALCULE_COL', 'CONCEDII', 'RETINERI', 'REVISAL_IST',
                                      'INTRETINUTI', 'PONTAJ', 'SPORURI', 'SAL_GR', 'ZILIERI', 'TICHETE', 'CONT_SAL',
                                      'PRIME_S', 'DIURNE', 'DU', 'DU_A', 'DU_DECES', 'DU_SAL', 'DU_SAL_C', 'DU_SOMAJ',
                                      'D205_SAL', 'CV_AVANS')
      INTO :t
  DO
    EXECUTE STATEMENT 'GRANT SELECT ON "' || t || '" TO USER SAGA_MCP_RO';
END^
SET TERM ; ^
COMMIT;
