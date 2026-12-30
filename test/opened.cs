// A window that closes itself, for testing launch_app.
using System;
using System.Windows.Forms;

static class Opened {
	[STAThread]
	static void Main() {
		var form = new Form { Text = "Opened by the test", Width = 300, Height = 120 };
		var timer = new Timer { Interval = 8000 };
		timer.Tick += (s, e) => form.Close();
		timer.Start();
		Application.Run(form);
	}
}
