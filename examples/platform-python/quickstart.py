"""Make one of the platform's agent tasks recurring: record it once, compile, approve, schedule.

    BYROTE_API_KEY=... python quickstart.py --byrote http://localhost:8321
"""

from __future__ import annotations

import argparse
import os

from byrote import Client, Recorder, Tenant

from app import CallContext, crm_contacts, sheet_append


# region recurring
def make_recurring(acme: Tenant, schedule: str = "0 8 * * *") -> None:
    # Your agent does the task once, as it does today. byrote records each tool call and its real output.
    ctx = CallContext(tenant=acme.id, actor=None, delivery="")
    with Recorder(acme, "contacts-to-sheet", task="Copy every contact to the sheet") as rec:
        for c in rec.call("crm.contacts", {}, lambda args: crm_contacts(ctx))["contacts"]:
            rec.call("sheet.append", {"name": c["name"], "email": c["email"]}, lambda row: sheet_append(row, ctx))
    job = acme.wait_job(acme.compile("contacts-to-sheet", rec.trace_id))
    acme.decide(job["result"]["approval_id"], approved=True, by="ada@acme.example")  # after a person reads the script
    acme.set_config({"policy": {"rules": [{"tool": "sheet.append", "effect": "allow"}]}})  # writes that may run unattended
    acme.schedule("contacts-to-sheet", schedule)
# endregion recurring


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--byrote", default="http://localhost:8321")
    parser.add_argument("--tenant", default="acme")
    parser.add_argument("--schedule", default="0 8 * * *")
    options = parser.parse_args()
    make_recurring(Client(options.byrote, os.environ["BYROTE_API_KEY"]).tenant(options.tenant), options.schedule)
    print(f"contacts-to-sheet is scheduled for {options.tenant}: {options.schedule}")
