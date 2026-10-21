"""The eight fictional vendors behind the demo invoices.

Each vendor has a fixed layout, number/date format, tax rate, payment terms and bank details,
so the same vendor always produces recognisably similar invoices (as real vendors do).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

D = Decimal


@dataclass(frozen=True)
class Item:
    description: str
    unit_low: Decimal
    unit_high: Decimal
    qty_low: int
    qty_high: int


@dataclass(frozen=True)
class Vendor:
    key: str
    name: str
    aliases: tuple[str, ...]
    tax_label: str
    tax_id: str
    address: tuple[str, ...]
    email: str
    currency: str
    layout: str  # classic | modern | compact
    number_format: str  # us (1,234.50) | eu (1.234,50)
    date_format: str  # strftime pattern
    tax_name: str
    tax_rate: Decimal
    terms_days: int
    terms_text: str
    requires_po: bool
    bank_lines: tuple[str, ...]
    bank_account: str | None  # normalised account identifier (ground truth for the bank fingerprint)
    number_pattern: str  # str.format pattern taking {n}
    first_number: int
    items: tuple[Item, ...]
    in_master: bool
    avg_total: Decimal  # the vendor's historical average before the demo period


VENDORS: tuple[Vendor, ...] = (
    Vendor(
        key="NW",
        name="Northwind Office Supply Co.",
        aliases=("Northwind Office Supply", "Northwind Supply"),
        tax_label="Tax ID",
        tax_id="84-2913377",
        address=("4410 Harbor Blvd, Unit 12", "Oakland, CA 94607", "United States"),
        email="billing@northwind-supply.example",
        currency="USD",
        layout="classic",
        number_format="us",
        date_format="%b %d, %Y",
        tax_name="Sales Tax",
        tax_rate=D("0.0825"),
        terms_days=30,
        terms_text="Net 30",
        requires_po=True,
        bank_lines=("Bank: First Harbor Bank", "Account 004417829310 / Routing 021000089"),
        bank_account="021000089-004417829310",
        number_pattern="NW-{n}",
        first_number=10471,
        items=(
            Item("A4 copy paper, 80gsm (box of 5 reams)", D("38.50"), D("38.50"), 4, 20),
            Item("Ergonomic office chair", D("219.00"), D("249.00"), 1, 4),
            Item("Toner cartridge HP 26X", D("142.90"), D("142.90"), 2, 6),
            Item("Whiteboard markers (pack of 12)", D("14.75"), D("14.75"), 3, 12),
            Item("Desk organiser set", D("27.40"), D("27.40"), 2, 10),
            Item("Shipping and handling", D("25.00"), D("45.00"), 1, 1),
        ),
        in_master=True,
        avg_total=D("910.00"),
    ),
    Vendor(
        key="BP",
        name="Bluepeak Cloud Services Ltd",
        aliases=("BluePeak Cloud Services Limited", "Bluepeak Cloud"),
        tax_label="VAT No.",
        tax_id="GB 284 6612 09",
        address=("71 Clerkenwell Road", "London EC1R 5BL", "United Kingdom"),
        email="accounts@bluepeak.example",
        currency="GBP",
        layout="modern",
        number_format="us",
        date_format="%d %B %Y",
        tax_name="VAT",
        tax_rate=D("0.20"),
        terms_days=30,
        terms_text="30 days from issue",
        requires_po=False,
        bank_lines=("IBAN GB29 NWBK 6016 1331 9268 19 · BIC NWBKGB2L",),
        bank_account="GB29NWBK60161331926819",
        number_pattern="BPC-2026-{n:04d}",
        first_number=187,
        items=(
            Item("Managed Kubernetes cluster (monthly)", D("890.00"), D("890.00"), 1, 1),
            Item("Object storage, per TB", D("21.00"), D("21.00"), 4, 30),
            Item("Premium support plan", D("450.00"), D("450.00"), 1, 1),
            Item("Engineering hours, platform migration", D("95.00"), D("95.00"), 4, 16),
            Item("Data egress, per 100 GB", D("7.50"), D("7.50"), 5, 40),
        ),
        in_master=True,
        avg_total=D("2650.00"),
    ),
    Vendor(
        key="HF",
        name="Helios Facility Management GmbH",
        aliases=("Helios Facility Management", "Helios FM GmbH"),
        tax_label="USt-IdNr.",
        tax_id="DE318552904",
        address=("Industriestraße 12 · 10115 Berlin · Germany",),
        email="rechnung@helios-fm.example",
        currency="EUR",
        layout="compact",
        number_format="eu",
        date_format="%d.%m.%Y",
        tax_name="VAT",
        tax_rate=D("0.19"),
        terms_days=14,
        terms_text="Payment within 14 days",
        requires_po=True,
        bank_lines=("IBAN DE89 3704 0044 0532 0130 00 · BIC COBADEFFXXX",),
        bank_account="DE89370400440532013000",
        number_pattern="HFM/26/{n:04d}",
        first_number=412,
        items=(
            Item("Office cleaning, monthly service", D("1180.00"), D("1180.00"), 1, 1),
            Item("Window cleaning", D("240.00"), D("240.00"), 1, 2),
            Item("HVAC filter replacement", D("36.50"), D("36.50"), 4, 18),
            Item("Waste disposal, per container", D("64.00"), D("64.00"), 2, 6),
            Item("Emergency call-out", D("185.00"), D("185.00"), 1, 1),
        ),
        in_master=True,
        avg_total=D("1890.00"),
    ),
    Vendor(
        key="CS",
        name="Cedar & Stone Legal LLP",
        aliases=("Cedar and Stone Legal", "Cedar & Stone LLP"),
        tax_label="Tax ID",
        tax_id="27-6603158",
        address=("900 Lexington Avenue, 14th Floor", "New York, NY 10065", "United States"),
        email="ar@cedarstone.example",
        currency="USD",
        layout="classic",
        number_format="us",
        date_format="%b %d, %Y",
        tax_name="Sales Tax",
        tax_rate=D("0"),
        terms_days=0,
        terms_text="Due on receipt",
        requires_po=False,
        bank_lines=(),
        bank_account=None,
        number_pattern="CS-{n}",
        first_number=7728,
        items=(
            Item("Contract review, senior associate (hours)", D("420.00"), D("420.00"), 1, 6),
            Item("Partner consultation (hours)", D("680.00"), D("680.00"), 1, 3),
            Item("Filing fees", D("150.00"), D("350.00"), 1, 1),
            Item("Document preparation", D("275.00"), D("275.00"), 1, 4),
        ),
        in_master=True,
        avg_total=D("2480.00"),
    ),
    Vendor(
        key="QD",
        name="Quantix Data Labs Inc.",
        aliases=("Quantix Data Labs", "Quantix Labs Inc"),
        tax_label="Tax ID",
        tax_id="46-1187290",
        address=("2200 Riverside Dr, Suite 300", "Austin, TX 78741", "United States"),
        email="invoices@quantix.example",
        currency="USD",
        layout="modern",
        number_format="us",
        date_format="%d %B %Y",
        tax_name="Sales Tax",
        tax_rate=D("0.0625"),
        terms_days=15,
        terms_text="Net 15",
        requires_po=False,
        bank_lines=("Account 7720 1184 0093 · Routing 111000614 · Lone Star Bank",),
        bank_account="111000614-772011840093",
        number_pattern="QDL-INV-{n:05d}",
        first_number=509,
        items=(
            Item("Analytics platform licence (seats)", D("49.00"), D("49.00"), 10, 40),
            Item("Dashboard build-out (fixed fee)", D("1250.00"), D("1250.00"), 1, 1),
            Item("Data engineering hours", D("135.00"), D("135.00"), 3, 12),
            Item("Warehouse compute credits", D("0.85"), D("0.85"), 400, 1600),
        ),
        in_master=True,
        avg_total=D("2120.00"),
    ),
    Vendor(
        key="ML",
        name="Maple Leaf Logistics Inc.",
        aliases=("Maple Leaf Logistics", "MapleLeaf Logistics"),
        tax_label="GST/HST No.",
        tax_id="81457 3302 RT0001",
        address=("55 Commerce Valley Dr W · Markham, ON L3T 7V9 · Canada",),
        email="billing@mapleleaf-logistics.example",
        currency="CAD",
        layout="compact",
        number_format="us",
        date_format="%Y-%m-%d",
        tax_name="HST",
        tax_rate=D("0.13"),
        terms_days=30,
        terms_text="Net 30",
        requires_po=False,
        bank_lines=("Transit 00172 · Institution 004 · Account 5530019",),
        bank_account="004-00172-5530019",
        number_pattern="MLL {n}",
        first_number=3298,
        items=(
            Item("LTL freight Toronto to Montreal (pallets)", D("146.00"), D("146.00"), 2, 10),
            Item("Fuel surcharge", D("38.00"), D("92.00"), 1, 1),
            Item("Warehouse storage, per pallet-week", D("9.80"), D("9.80"), 10, 60),
            Item("Liftgate delivery", D("75.00"), D("75.00"), 1, 2),
        ),
        in_master=True,
        avg_total=D("1340.00"),
    ),
    Vendor(
        key="OR",
        name="Orbit Print & Signage",
        aliases=("Orbit Print and Signage", "Orbit Print"),
        tax_label="Tax ID",
        tax_id="91-3378054",
        address=("1838 W Grand Ave", "Chicago, IL 60622", "United States"),
        email="orders@orbitprint.example",
        currency="USD",
        layout="classic",
        number_format="us",
        date_format="%b %d, %Y",
        tax_name="Sales Tax",
        tax_rate=D("0.1025"),
        terms_days=15,
        terms_text="Net 15",
        requires_po=False,
        bank_lines=("Bank: Lakeshore Credit Union", "Account 330918274 / Routing 271070801"),
        bank_account="271070801-330918274",
        number_pattern="ORB-{n}",
        first_number=2207,
        items=(
            Item("Business cards, 500 pcs", D("48.00"), D("48.00"), 2, 6),
            Item("Roll-up banner 85x200 cm", D("129.00"), D("129.00"), 1, 3),
            Item("Flyers A5, 1000 pcs", D("96.00"), D("96.00"), 1, 3),
            Item("Vinyl window lettering", D("210.00"), D("210.00"), 1, 1),
        ),
        in_master=True,
        avg_total=D("720.00"),
    ),
    Vendor(
        key="VC",
        name="Verdant Catering Co.",
        aliases=("Verdant Catering",),
        tax_label="VAT No.",
        tax_id="IE 6388047V",
        address=("14 Grand Canal Quay", "Dublin D02 X576", "Ireland"),
        email="hello@verdant-catering.example",
        currency="EUR",
        layout="modern",
        number_format="us",
        date_format="%d %B %Y",
        tax_name="VAT",
        tax_rate=D("0.135"),
        terms_days=14,
        terms_text="14 days",
        requires_po=False,
        bank_lines=("IBAN IE29 AIBK 9311 5212 3456 78 · BIC AIBKIE2D",),
        bank_account="IE29AIBK93115212345678",
        number_pattern="VC-26-{n:03d}",
        first_number=114,
        items=(
            Item("Team lunch buffet, per person", D("18.50"), D("18.50"), 12, 60),
            Item("Coffee and pastries, per person", D("7.90"), D("7.90"), 10, 40),
            Item("Event staff (hours)", D("32.00"), D("32.00"), 4, 16),
            Item("Equipment hire", D("85.00"), D("85.00"), 1, 1),
        ),
        # Not in the vendor master: its first invoice must be flagged as a new vendor.
        in_master=False,
        avg_total=D("0"),
    ),
)

BY_KEY = {v.key: v for v in VENDORS}

# The demo company receiving every invoice.
BILL_TO = ("InvoicePilot Demo Corp", "1200 Market Street, Suite 400", "San Francisco, CA 94103")

# A different bank account used by the "changed bank details" fraud scenario.
FRAUD_BANK_LINES = ("IBAN GB02 MIDL 4005 1572 8803 14 · BIC MIDLGB22",)
FRAUD_BANK_ACCOUNT = "GB02MIDL40051572880314"
