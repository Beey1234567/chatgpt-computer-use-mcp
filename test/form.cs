// A small card board for the test. It writes what happened to it to a file.
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

static class TestWindow {
	[STAThread]
	static void Main(string[] args) {
		string opened = "", chosen = "";
		int saved = 0;
		var font = new Font("Segoe UI", 11);
		var form = new Form { Text = "Computer use test", StartPosition = FormStartPosition.CenterScreen, ClientSize = new Size(860, 520), TopMost = true, Font = font, BackColor = Color.White };
		var name = new TextBox { AccessibleName = "Name", Bounds = new Rectangle(20, 20, 260, 30) };
		var notes = new TextBox { AccessibleName = "Notes", Bounds = new Rectangle(300, 20, 260, 30) };
		var size = new ComboBox { AccessibleName = "Size", Bounds = new Rectangle(580, 20, 120, 30), DropDownStyle = ComboBoxStyle.DropDownList };
		size.Items.AddRange(new object[] { "Small", "Medium", "Large" });
		var save = new Button { Text = "Save", Bounds = new Rectangle(720, 18, 120, 34) };
		save.Click += (s, e) => saved++;

		var rows = new ListBox { AccessibleName = "Rows", Bounds = new Rectangle(20, 70, 200, 430) };
		for (int i = 1; i <= 200; i++) rows.Items.Add("Row " + i);
		rows.DoubleClick += (s, e) => opened = rows.Text;

		// Two columns and a card that follows the mouse.
		var board = new Panel { Bounds = new Rectangle(240, 70, 600, 430), BackColor = Color.WhiteSmoke };
		var done = new Rectangle(305, 0, 295, 430);
		board.Paint += (s, e) => {
			e.Graphics.FillRectangle(Brushes.Honeydew, done);
			e.Graphics.DrawString("To do", font, Brushes.Black, 14, 12);
			e.Graphics.DrawString("Done", font, Brushes.Black, done.X + 14, 12);
		};
		var card = new Label { Text = "Drag me", Bounds = new Rectangle(40, 80, 200, 90), BackColor = Color.RoyalBlue, ForeColor = Color.White, TextAlign = ContentAlignment.MiddleCenter };
		var grip = Point.Empty;
		card.MouseDown += (s, e) => { grip = e.Location; };
		card.MouseMove += (s, e) => { if (e.Button == MouseButtons.Left) card.Location = new Point(card.Left + e.X - grip.X, card.Top + e.Y - grip.Y); };
		var menu = new ContextMenuStrip { Font = font };
		foreach (var item in new[] { "Rename", "Archive" }) { var label = item; menu.Items.Add(label, null, (s, e) => chosen = label); }
		card.ContextMenuStrip = menu;
		board.Controls.Add(card);

		var timer = new Timer { Interval = 100 };
		timer.Tick += (s, e) => {
			var column = done.Contains(card.Bounds) ? "Done" : "To do";
			try { File.WriteAllLines(args[0], new[] { name.Text, notes.Text, size.Text, saved.ToString(), rows.TopIndex.ToString(), opened, column, chosen }); }
			catch (IOException) { } // the test is reading it; the next tick writes again
		};
		form.Controls.AddRange(new Control[] { name, notes, size, save, rows, board });
		form.Shown += (s, e) => { form.Activate(); timer.Start(); };
		Application.Run(form);
	}
}
