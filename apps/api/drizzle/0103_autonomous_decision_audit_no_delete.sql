-- Decision audits may still be updated with outcome/evaluation fields by the runtime.
-- Deleting audit rows is not part of any application workflow and would erase
-- the historical explanation for product-selection decisions.
REVOKE DELETE ON TABLE public.autonomous_decision_audits FROM affiliateos_runtime;
