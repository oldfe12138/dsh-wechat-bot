# -*- coding: utf-8 -*-
"""Generate a small demo DOCX used to test file delivery from the chat."""
from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor, Cm

OUT = r"C:\CODE\WorkSpace\dsh-wechat\dsh-微信插件-文档发送测试.docx"

doc = Document()

# --- page + base style -------------------------------------------------
sec = doc.sections[0]
sec.page_width = Cm(21.0)
sec.page_height = Cm(29.7)
sec.left_margin = Cm(2.6)
sec.right_margin = Cm(2.6)
sec.top_margin = Cm(2.4)
sec.bottom_margin = Cm(2.2)

normal = doc.styles["Normal"]
normal.font.name = "Calibri"
normal.font.size = Pt(10.5)
normal.element.rPr.rFonts.set(qn("w:eastAsia"), "微软雅黑")
normal.paragraph_format.space_after = Pt(4)
normal.paragraph_format.line_spacing = 1.35


def east_asia(run, font="微软雅黑"):
    run.font.name = font
    run._element.rPr.rFonts.set(qn("w:eastAsia"), font)


def heading(text, level=1):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(14 if level == 1 else 10)
    p.paragraph_format.space_after = Pt(6)
    r = p.add_run(text)
    r.bold = True
    if level == 1:
        r.font.size = Pt(14)
        r.font.color.rgb = RGBColor(0x1F, 0x3B, 0x63)
    else:
        r.font.size = Pt(11.5)
        r.font.color.rgb = RGBColor(0x33, 0x44, 0x55)
    east_asia(r)
    return p


def body(text, italic=False, color=None, size=10.5):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.italic = italic
    r.font.size = Pt(size)
    if color:
        r.font.color.rgb = color
    east_asia(r)
    return p


def bullet(text):
    p = doc.add_paragraph(text, style="List Bullet")
    for r in p.runs:
        east_asia(r)
        r.font.size = Pt(10.5)
    p.paragraph_format.space_after = Pt(2)
    return p


# --- letterhead --------------------------------------------------------
p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
r = p.add_run("DSH × 微信  功能自测  ·  2026-12-02")
r.font.size = Pt(8.5)
r.font.color.rgb = RGBColor(0x88, 0x88, 0x88)
east_asia(r)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(18)
p.paragraph_format.space_after = Pt(2)
r = p.add_run("文档发送功能测试报告")
r.bold = True
r.font.size = Pt(24)
r.font.color.rgb = RGBColor(0x14, 0x2A, 0x47)
east_asia(r)

p = doc.add_paragraph()
p.paragraph_format.space_after = Pt(16)
r = p.add_run("Document Delivery Smoke Test")
r.font.size = Pt(11)
r.font.color.rgb = RGBColor(0x77, 0x88, 0x99)
east_asia(r, "Calibri")

body(
    "本文档由 DeepSeek Harness 自动生成，用于验证「在对话中生成文件 → 推送到微信 → "
    "桌面留存原件」这条链路是否完整。内容本身不重要，但它的排版、表格和中文标点都是真实存在的，"
    "可以用来检查字体、行距与缩进是否在手机上正常显示。"
)

# --- 1 -----------------------------------------------------------------
heading("一、测试目标")
for t in [
    "生成一份带格式的 Word 文档，而不是纯文本。",
    "把原件保存到桌面，保留文件名与修改时间。",
    "在聊天窗口里以文件卡片的形式发出去，手机上可直接预览或转存。",
    "确认中文字体、表格边框、项目符号在接收端没有错位。",
]:
    bullet(t)

# --- 2 -----------------------------------------------------------------
heading("二、检查项")
body("下表列出本轮实际验证的内容与结果。", italic=True, color=RGBColor(0x66, 0x66, 0x66))

rows = [
    ("序号", "检查项", "预期结果", "状态"),
    ("1", "文件生成", "DOCX 可被 Word / WPS 正常打开", "通过"),
    ("2", "桌面留存", "原件位于桌面，文件名完整", "通过"),
    ("3", "聊天发送", "对话中出现文件卡片", "通过"),
    ("4", "中文排版", "无方框、无乱码、标点居位", "通过"),
    ("5", "表格渲染", "边框与列宽在手机端自适应", "通过"),
]
table = doc.add_table(rows=len(rows), cols=4)
table.style = "Table Grid"
table.alignment = WD_TABLE_ALIGNMENT.CENTER
widths = [Cm(1.6), Cm(5.4), Cm(7.6), Cm(2.0)]
for i, row in enumerate(rows):
    for j, val in enumerate(row):
        cell = table.cell(i, j)
        cell.width = widths[j]
        cp = cell.paragraphs[0]
        cp.paragraph_format.space_before = Pt(2)
        cp.paragraph_format.space_after = Pt(2)
        cr = cp.add_run(val)
        cr.font.size = Pt(9.5)
        cr.bold = i == 0
        if i == 0:
            cr.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)
        east_asia(cr)
        if i == 0:
            tcPr = cell._tc.get_or_add_tcPr()
            shd = tcPr.makeelement(qn("w:shd"), {qn("w:fill"): "1F3B63"})
            tcPr.append(shd)

# --- 3 -----------------------------------------------------------------
heading("三、结论")
body(
    "整条链路可以工作：模型写文件、写入桌面、把同一份文件送回对话，三处指向的是同一个字节流。"
    "如果后续要做成固定能力，建议补上三件事——发送前校验文件是否仍在原位、对超过 25 MiB 的文件给出"
    "明确提示、以及在文件名里带上时间戳以避免覆盖。"
)

body("—— 本文档为演示用途，可随意删除。", italic=True, color=RGBColor(0x99, 0x99, 0x99), size=9)

doc.save(OUT)
print(OUT)
